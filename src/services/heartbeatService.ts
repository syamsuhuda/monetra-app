export const HEARTBEAT_TIMEOUT_MS = 5_000;

export interface HeartbeatPingResult {
  skipped: boolean;
  ok: boolean;
  status?: number;
  reason?:
    | 'not_configured'
    | 'invalid_url'
    | 'http_error'
    | 'timeout'
    | 'network_error';
}

/**
 * Sends a non-blocking, fail-open external dead-man's switch heartbeat GET ping.
 * - No-op when URL is unset or empty.
 * - Allows `https://` only and uses `redirect: 'manual'` for Workers compatibility.
 * - Never throws and never logs the heartbeat URL, path, query, or token.
 */
export async function pingExternalHeartbeat(
  rawUrl: string | null | undefined,
  label: string = 'cron'
): Promise<HeartbeatPingResult> {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return { skipped: true, ok: true, reason: 'not_configured' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    console.warn(`[heartbeat:${label}] Invalid heartbeat URL (skipped)`);
    return { skipped: true, ok: false, reason: 'invalid_url' };
  }

  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    console.warn(`[heartbeat:${label}] Rejected non-https heartbeat URL (skipped)`);
    return { skipped: true, ok: false, reason: 'invalid_url' };
  }

  try {
    const response = await fetch(parsed.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'Cache-Control': 'no-cache',
      },
      signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS),
    });

    await response.body?.cancel().catch(() => undefined);

    if (response.status >= 200 && response.status < 300) {
      return { skipped: false, ok: true, status: response.status };
    }

    console.warn(`[heartbeat:${label}] Non-2xx heartbeat response`, {
      status: response.status,
    });
    return {
      skipped: false,
      ok: false,
      status: response.status,
      reason: 'http_error',
    };
  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.name === 'TimeoutError' || err.name === 'AbortError');
    console.warn(`[heartbeat:${label}] Heartbeat ping failed`, {
      reason: isTimeout ? 'timeout' : 'network_error',
    });
    return {
      skipped: false,
      ok: false,
      reason: isTimeout ? 'timeout' : 'network_error',
    };
  }
}
