import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseAdmin } from '../lib/supabase';
import type { Env } from '../types/env';
import {
  type AlertDispatchResult,
  dispatchMultiChannelAlert,
  formatSecurityTimestampWib,
  sanitizeHeaderField,
} from './securityAlertService';
import { escapeHtml } from './telegramService';

export const WA_WATCHDOG_SERVICE_NAME = 'tanda-wa-gateway';
export const WA_WATCHDOG_CRON_EXPRESSION = '*/15 * * * *';

const DEFAULT_FAIL_THRESHOLD = 2;
const DEFAULT_COOLDOWN_MINUTES = 180;
const DEFAULT_TIMEOUT_MS = 10_000;

export type ServiceHealthStatus = 'healthy' | 'degraded' | 'down';

export type ProbeClassification =
  | 'healthy'
  | 'transient_failure'
  | 'terminal_auth_down';

export interface WaGatewayHealthPayload {
  ok?: unknown;
  status?: unknown;
  lastError?: unknown;
  uptimeSec?: unknown;
  connectedAt?: unknown;
  memoryMb?: unknown;
  authStorage?: unknown;
  botState?: {
    monetraEnabled?: unknown;
    outboundEnabled?: unknown;
    updatedAt?: unknown;
  } | null;
}

export interface ServiceHealthStateRow {
  service_name: string;
  status: ServiceHealthStatus;
  consecutive_failures: number;
  last_reported_gateway_status: string | null;
  last_error: string | null;
  last_memory_mb: number | null;
  down_since: string | null;
  last_checked_at: string;
  last_alerted_at: string | null;
  updated_at: string;
}

export interface WaHealthProbeResult {
  classification: ProbeClassification;
  httpStatus: number | null;
  gatewayStatus: string | null;
  lastError: string | null;
  memoryMb: number | null;
  uptimeSec: number | null;
  botState: {
    monetraEnabled: boolean | null;
    outboundEnabled: boolean | null;
  } | null;
  reasonSummary: string;
}

export interface WaWatchdogRunResult {
  skipped: boolean;
  reason?: string;
  classification?: ProbeClassification;
  previousStatus?: ServiceHealthStatus;
  currentStatus?: ServiceHealthStatus;
  consecutiveFailures?: number;
  alertSent?: 'outage' | 'reminder' | 'recovery' | null;
  dispatchResult?: AlertDispatchResult;
}

const TERMINAL_STATUS_SET = new Set([
  'waiting_pair',
  'logged_out',
  'disconnected_logged_out',
]);

const TERMINAL_ERROR_REGEX =
  /\b(?:logged[_\s-]*out|logout|bad\s*mac|waiting[_\s-]*pair|session\s*(?:closed|expired|invalid))\b|\b401\b/i;

function clampInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function resolveWatchdogConfig(env: Env): {
  healthUrl: string | null;
  failThreshold: number;
  cooldownMinutes: number;
  timeoutMs: number;
} {
  const rawUrl = env.WA_GATEWAY_HEALTH_URL?.trim();
  const healthUrl = rawUrl ? rawUrl : null;
  return {
    healthUrl,
    failThreshold: clampInt(
      env.WA_WATCHDOG_FAIL_THRESHOLD,
      DEFAULT_FAIL_THRESHOLD,
      1,
      5
    ),
    cooldownMinutes: clampInt(
      env.WA_WATCHDOG_ALERT_COOLDOWN_MINUTES,
      DEFAULT_COOLDOWN_MINUTES,
      15,
      1440
    ),
    timeoutMs: clampInt(
      env.WA_WATCHDOG_TIMEOUT_MS,
      DEFAULT_TIMEOUT_MS,
      3_000,
      20_000
    ),
  };
}

function sanitizeGatewayError(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return sanitizeHeaderField(value, 200);
}

export function isTerminalAuthCondition(
  gatewayStatus: string | null | undefined,
  lastError: string | null | undefined
): boolean {
  const normStatus = gatewayStatus?.trim().toLowerCase() ?? '';
  if (TERMINAL_STATUS_SET.has(normStatus)) return true;
  if (lastError && TERMINAL_ERROR_REGEX.test(lastError)) return true;
  return false;
}

/**
 * Classifies a parsed GET /health response or network/HTTP failure.
 * Keeps `status === "connected"` HEALTHY even when botState pauses are active (`/bot off`).
 */
export function classifyWaHealthProbe(input: {
  httpStatus: number | null;
  payload?: WaGatewayHealthPayload | null;
  transportError?: string | null;
}): WaHealthProbeResult {
  const payload = input.payload ?? null;
  const gatewayStatus =
    typeof payload?.status === 'string' && payload.status.trim()
      ? sanitizeHeaderField(payload.status, 64)
      : null;
  const payloadLastError = sanitizeGatewayError(payload?.lastError);
  const memoryMb =
    typeof payload?.memoryMb === 'number' && Number.isFinite(payload.memoryMb)
      ? Math.round(payload.memoryMb * 10) / 10
      : null;
  const uptimeSec =
    typeof payload?.uptimeSec === 'number' && Number.isFinite(payload.uptimeSec)
      ? Math.max(0, Math.round(payload.uptimeSec))
      : null;
  const botState =
    payload?.botState && typeof payload.botState === 'object'
      ? {
          monetraEnabled:
            typeof payload.botState.monetraEnabled === 'boolean'
              ? payload.botState.monetraEnabled
              : null,
          outboundEnabled:
            typeof payload.botState.outboundEnabled === 'boolean'
              ? payload.botState.outboundEnabled
              : null,
        }
      : null;

  if (input.transportError) {
    const cleanErr = sanitizeGatewayError(input.transportError) ?? 'Network error';
    return {
      classification: 'transient_failure',
      httpStatus: null,
      gatewayStatus: null,
      lastError: cleanErr,
      memoryMb: null,
      uptimeSec: null,
      botState: null,
      reasonSummary: cleanErr,
    };
  }

  if (
    input.httpStatus === 200 &&
    payload?.ok === true &&
    gatewayStatus?.toLowerCase() === 'connected'
  ) {
    return {
      classification: 'healthy',
      httpStatus: 200,
      gatewayStatus: 'connected',
      lastError: null,
      memoryMb,
      uptimeSec,
      botState,
      reasonSummary: 'connected',
    };
  }

  if (isTerminalAuthCondition(gatewayStatus, payloadLastError)) {
    return {
      classification: 'terminal_auth_down',
      httpStatus: input.httpStatus,
      gatewayStatus: gatewayStatus ?? 'logged_out',
      lastError: payloadLastError,
      memoryMb,
      uptimeSec,
      botState,
      reasonSummary: gatewayStatus || payloadLastError || 'Sesi WhatsApp logout',
    };
  }

  if (input.httpStatus !== null && input.httpStatus !== 200) {
    const httpErr = payloadLastError || `HTTP ${input.httpStatus}`;
    return {
      classification: 'transient_failure',
      httpStatus: input.httpStatus,
      gatewayStatus,
      lastError: httpErr,
      memoryMb,
      uptimeSec,
      botState,
      reasonSummary: `HTTP ${input.httpStatus}${gatewayStatus ? ` (${gatewayStatus})` : ''}`,
    };
  }

  const fallbackErr = payloadLastError || gatewayStatus || 'Response tidak valid';
  return {
    classification: 'transient_failure',
    httpStatus: input.httpStatus,
    gatewayStatus,
    lastError: sanitizeGatewayError(fallbackErr),
    memoryMb,
    uptimeSec,
    botState,
    reasonSummary: gatewayStatus || fallbackErr,
  };
}

export function formatDurationHuman(totalSeconds: number): string {
  const safeSecs = Math.max(0, Math.round(totalSeconds));
  if (safeSecs < 60) {
    return safeSecs === 0 ? '< 1 menit' : `${safeSecs} detik`;
  }
  const totalMins = Math.floor(safeSecs / 60);
  if (totalMins < 60) {
    return `${totalMins} menit`;
  }
  const hours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (hours < 24) {
    return remMins > 0 ? `${hours} jam ${remMins} menit` : `${hours} jam`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} hari ${remHours} jam` : `${days} hari`;
}

export function formatDowntimeBetweenIso(
  downSinceIso: string | null | undefined,
  recoveredAtIso: string
): string {
  if (!downSinceIso) return 'Tidak diketahui';
  const startMs = Date.parse(downSinceIso);
  const endMs = Date.parse(recoveredAtIso);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
    return '< 1 menit';
  }
  return formatDurationHuman((endMs - startMs) / 1000);
}

export function buildOutageAlertMessages(params: {
  isReminder: boolean;
  classification: 'transient_failure' | 'terminal_auth_down';
  reasonSummary: string;
  lastError: string | null;
  consecutiveFailures: number;
  memoryMb: number | null;
  downSinceIso: string;
  checkedAtIso: string;
}): {
  telegramHtml: string;
  emailSubject: string;
  emailHtml: string;
} {
  const prefix = params.isReminder ? '[REMINDER]' : '[ALERT]';
  const title = `${prefix} Bot WhatsApp (${WA_WATCHDOG_SERVICE_NAME}) Terputus`;
  const wibTime = formatSecurityTimestampWib(params.checkedAtIso);
  const downDuration = formatDowntimeBetweenIso(params.downSinceIso, params.checkedAtIso);

  const advice =
    params.classification === 'terminal_auth_down'
      ? 'Sesi WhatsApp terputus/logout. Hapus sesi atau panggil POST /reset-session lalu POST /pair ulang.'
      : 'Cek VPS via SSH: pm2 status && pm2 logs tanda-wa-gateway --lines 30 --nostream';

  const telegramLines = [
    `${params.isReminder ? '🔁' : '🚨'} <b>${escapeHtml(title)}</b>`,
    '',
    `• <b>Waktu (WIB):</b> ${escapeHtml(wibTime)}`,
    `• <b>Status/Penyebab:</b> <code>${escapeHtml(params.reasonSummary)}</code>`,
    `• <b>Error Terakhir:</b> <code>${escapeHtml(params.lastError ?? 'Tidak ada detail')}</code>`,
    `• <b>Gagal Beruntun:</b> ${params.consecutiveFailures}x`,
  ];
  if (params.memoryMb !== null) {
    telegramLines.push(`• <b>Memori VPS Terakhir:</b> ${params.memoryMb.toFixed(1)} MB`);
  }
  if (params.isReminder) {
    telegramLines.push(`• <b>Durasi Down:</b> ${escapeHtml(downDuration)}`);
  }
  telegramLines.push('', `💡 <b>Saran:</b> <code>${escapeHtml(advice)}</code>`);

  const emailRows = [
    `<tr><td style="padding:6px 0;color:#64748B;">Waktu (WIB)</td><td style="padding:6px 0;font-weight:600;color:#0F172A;">${escapeHtml(wibTime)}</td></tr>`,
    `<tr><td style="padding:6px 0;color:#64748B;">Status/Penyebab</td><td style="padding:6px 0;font-weight:600;color:#DC2626;">${escapeHtml(params.reasonSummary)}</td></tr>`,
    `<tr><td style="padding:6px 0;color:#64748B;">Error Terakhir</td><td style="padding:6px 0;color:#0F172A;">${escapeHtml(params.lastError ?? 'Tidak ada detail')}</td></tr>`,
    `<tr><td style="padding:6px 0;color:#64748B;">Gagal Beruntun</td><td style="padding:6px 0;color:#0F172A;">${params.consecutiveFailures}x</td></tr>`,
  ];
  if (params.memoryMb !== null) {
    emailRows.push(
      `<tr><td style="padding:6px 0;color:#64748B;">Memori VPS</td><td style="padding:6px 0;color:#0F172A;">${params.memoryMb.toFixed(1)} MB</td></tr>`
    );
  }
  if (params.isReminder) {
    emailRows.push(
      `<tr><td style="padding:6px 0;color:#64748B;">Durasi Down</td><td style="padding:6px 0;color:#0F172A;">${escapeHtml(downDuration)}</td></tr>`
    );
  }

  const emailHtml = `
<!DOCTYPE html>
<html lang="id">
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:24px;background-color:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:520px;margin:0 auto;background:#FFFFFF;border:1px solid #FECACA;border-radius:16px;padding:24px;">
    <div style="display:inline-block;padding:5px 12px;border-radius:999px;background:#FEF2F2;color:#DC2626;font-size:12px;font-weight:700;">
      Monetra Health Watchdog
    </div>
    <h1 style="margin:14px 0 8px;font-size:18px;font-weight:700;color:#0F172A;">${escapeHtml(title)}</h1>
    <table style="width:100%;border-collapse:collapse;font-size:13px;margin:12px 0;">
      ${emailRows.join('\n      ')}
    </table>
    <div style="margin-top:16px;padding:12px 14px;border-radius:10px;background:#FFF7ED;border:1px solid #FED7AA;font-size:13px;color:#9A3412;">
      <strong>Saran Tindakan:</strong><br />
      <code style="word-break:break-word;">${escapeHtml(advice)}</code>
    </div>
  </div>
</body>
</html>`.trim();

  return {
    telegramHtml: telegramLines.join('\n'),
    emailSubject: title,
    emailHtml,
  };
}

export function buildRecoveryAlertMessages(params: {
  downSinceIso: string | null;
  recoveredAtIso: string;
  uptimeSec: number | null;
  memoryMb: number | null;
  botState: WaHealthProbeResult['botState'];
}): {
  telegramHtml: string;
  emailSubject: string;
  emailHtml: string;
} {
  const title = `[PULIH] Bot WhatsApp (${WA_WATCHDOG_SERVICE_NAME}) Kembali Online`;
  const wibTime = formatSecurityTimestampWib(params.recoveredAtIso);
  const downtime = formatDowntimeBetweenIso(params.downSinceIso, params.recoveredAtIso);
  const uptimeLabel =
    params.uptimeSec !== null ? formatDurationHuman(params.uptimeSec) : 'Tidak diketahui';
  const botStateLabel = params.botState
    ? `monetra=${params.botState.monetraEnabled === false ? 'OFF' : 'ON'}, outbound=${params.botState.outboundEnabled === false ? 'OFF' : 'ON'}`
    : 'Aktif';

  const telegramLines = [
    `✅ <b>${escapeHtml(title)}</b>`,
    '',
    `• <b>Waktu Pulih (WIB):</b> ${escapeHtml(wibTime)}`,
    `• <b>Durasi Downtime:</b> ${escapeHtml(downtime)}`,
    `• <b>Uptime Gateway:</b> ${escapeHtml(uptimeLabel)}`,
  ];
  if (params.memoryMb !== null) {
    telegramLines.push(`• <b>Memori VPS:</b> ${params.memoryMb.toFixed(1)} MB`);
  }
  telegramLines.push(`• <b>Status Bot:</b> <code>${escapeHtml(botStateLabel)}</code>`);

  const emailRows = [
    `<tr><td style="padding:6px 0;color:#64748B;">Waktu Pulih (WIB)</td><td style="padding:6px 0;font-weight:600;color:#0F172A;">${escapeHtml(wibTime)}</td></tr>`,
    `<tr><td style="padding:6px 0;color:#64748B;">Durasi Downtime</td><td style="padding:6px 0;font-weight:600;color:#059669;">${escapeHtml(downtime)}</td></tr>`,
    `<tr><td style="padding:6px 0;color:#64748B;">Uptime Saat Ini</td><td style="padding:6px 0;color:#0F172A;">${escapeHtml(uptimeLabel)}</td></tr>`,
    `<tr><td style="padding:6px 0;color:#64748B;">Status Bot</td><td style="padding:6px 0;color:#0F172A;">${escapeHtml(botStateLabel)}</td></tr>`,
  ];
  if (params.memoryMb !== null) {
    emailRows.splice(
      3,
      0,
      `<tr><td style="padding:6px 0;color:#64748B;">Memori VPS</td><td style="padding:6px 0;color:#0F172A;">${params.memoryMb.toFixed(1)} MB</td></tr>`
    );
  }

  const emailHtml = `
<!DOCTYPE html>
<html lang="id">
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:24px;background-color:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:520px;margin:0 auto;background:#FFFFFF;border:1px solid #A7F3D0;border-radius:16px;padding:24px;">
    <div style="display:inline-block;padding:5px 12px;border-radius:999px;background:#ECFDF5;color:#059669;font-size:12px;font-weight:700;">
      Monetra Health Watchdog
    </div>
    <h1 style="margin:14px 0 8px;font-size:18px;font-weight:700;color:#0F172A;">${escapeHtml(title)}</h1>
    <table style="width:100%;border-collapse:collapse;font-size:13px;margin:12px 0;">
      ${emailRows.join('\n      ')}
    </table>
  </div>
</body>
</html>`.trim();

  return {
    telegramHtml: telegramLines.join('\n'),
    emailSubject: title,
    emailHtml,
  };
}

async function probeWaGatewayHealth(
  healthUrl: string,
  timeoutMs: number
): Promise<WaHealthProbeResult> {
  try {
    const response = await fetch(healthUrl, {
      method: 'GET',
      headers: {
        'Cache-Control': 'no-cache',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    const rawText = await response.text().catch(() => '');
    let parsedPayload: WaGatewayHealthPayload | null = null;
    if (rawText.trim()) {
      try {
        const json = JSON.parse(rawText) as unknown;
        if (json && typeof json === 'object') {
          parsedPayload = json as WaGatewayHealthPayload;
        }
      } catch {
        if (response.status === 200) {
          return classifyWaHealthProbe({
            httpStatus: 200,
            transportError: 'Malformed JSON from /health',
          });
        }
      }
    }

    return classifyWaHealthProbe({
      httpStatus: response.status,
      payload: parsedPayload,
    });
  } catch (err) {
    const errMsg =
      err instanceof Error
        ? err.name === 'TimeoutError' || err.name === 'AbortError'
          ? `Timeout (${timeoutMs}ms)`
          : err.message
        : 'Unknown fetch error';
    return classifyWaHealthProbe({
      httpStatus: null,
      transportError: errMsg,
    });
  }
}

/**
 * Executes one stateless-safe cron cycle of the external WA Gateway Health Watchdog.
 * Completely opt-in: skips silently when `WA_GATEWAY_HEALTH_URL` is unset/empty.
 */
export async function runWaGatewayWatchdog(
  env: Env,
  options?: {
    supabaseOverride?: SupabaseClient | null;
    now?: Date;
  }
): Promise<WaWatchdogRunResult> {
  const cfg = resolveWatchdogConfig(env);
  if (!cfg.healthUrl) {
    return { skipped: true, reason: 'WA_GATEWAY_HEALTH_URL not configured' };
  }

  const now = options?.now ?? new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const cooldownMs = cfg.cooldownMinutes * 60_000;

  let supabase: SupabaseClient | null = null;
  if (options?.supabaseOverride !== undefined) {
    supabase = options.supabaseOverride;
  } else if (env.SUPABASE_URL?.trim() && env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
    supabase = createSupabaseAdmin(env);
  }

  const probe = await probeWaGatewayHealth(cfg.healthUrl, cfg.timeoutMs);

  let prevState: ServiceHealthStateRow = {
    service_name: WA_WATCHDOG_SERVICE_NAME,
    status: 'healthy',
    consecutive_failures: 0,
    last_reported_gateway_status: null,
    last_error: null,
    last_memory_mb: null,
    down_since: null,
    last_checked_at: nowIso,
    last_alerted_at: null,
    updated_at: nowIso,
  };

  let stateReadFailed = false;

  if (supabase && typeof supabase.from === 'function') {
    try {
      const { data, error } = await supabase
        .from('service_health_state')
        .select('*')
        .eq('service_name', WA_WATCHDOG_SERVICE_NAME)
        .maybeSingle();

      if (error) {
        stateReadFailed = true;
        console.warn(
          '[watchdog:wa-gateway] Failed reading service_health_state:',
          error.message ?? error.code ?? 'DB error'
        );
      } else if (data) {
        const row = data as Partial<ServiceHealthStateRow>;
        prevState = {
          service_name: WA_WATCHDOG_SERVICE_NAME,
          status:
            row.status === 'degraded' || row.status === 'down'
              ? row.status
              : 'healthy',
          consecutive_failures: Math.max(0, Number(row.consecutive_failures ?? 0)),
          last_reported_gateway_status: row.last_reported_gateway_status ?? null,
          last_error: row.last_error ?? null,
          last_memory_mb:
            row.last_memory_mb !== null && row.last_memory_mb !== undefined
              ? Number(row.last_memory_mb)
              : null,
          down_since: row.down_since ?? null,
          last_checked_at: row.last_checked_at ?? nowIso,
          last_alerted_at: row.last_alerted_at ?? null,
          updated_at: row.updated_at ?? nowIso,
        };
      }
    } catch (err) {
      stateReadFailed = true;
      console.warn(
        '[watchdog:wa-gateway] Failed reading service_health_state:',
        err instanceof Error ? err.message : 'Unknown error'
      );
    }
  }

  if (stateReadFailed) {
    return {
      skipped: true,
      reason: 'state_read_failed',
      classification: probe.classification,
      alertSent: null,
    };
  }

  const previousStatus = prevState.status;
  let nextStatus: ServiceHealthStatus = 'healthy';
  let nextConsecutive = 0;
  let nextDownSince: string | null = null;
  let nextLastAlertedAt: string | null = prevState.last_alerted_at;
  let alertToSend: 'outage' | 'reminder' | 'recovery' | null = null;

  if (probe.classification === 'healthy') {
    nextStatus = 'healthy';
    nextConsecutive = 0;
    nextDownSince = null;
    if (previousStatus === 'down') {
      alertToSend = 'recovery';
    }
  } else if (probe.classification === 'terminal_auth_down') {
    nextConsecutive = prevState.consecutive_failures + 1;
    nextDownSince = prevState.down_since ?? nowIso;
    nextStatus = 'down';

    const prevWasTerminal = isTerminalAuthCondition(
      prevState.last_reported_gateway_status,
      prevState.last_error
    );

    if (previousStatus !== 'down' || !prevWasTerminal) {
      alertToSend = 'outage';
      nextLastAlertedAt = nowIso;
    } else {
      const lastAlertMs = prevState.last_alerted_at
        ? Date.parse(prevState.last_alerted_at)
        : Number.NaN;
      if (Number.isNaN(lastAlertMs) || nowMs - lastAlertMs >= cooldownMs) {
        alertToSend = 'reminder';
        nextLastAlertedAt = nowIso;
      }
    }
  } else {
    // transient_failure
    nextConsecutive = prevState.consecutive_failures + 1;
    nextDownSince = prevState.down_since ?? nowIso;

    if (nextConsecutive < cfg.failThreshold) {
      nextStatus = 'degraded';
    } else {
      nextStatus = 'down';
      if (previousStatus !== 'down') {
        alertToSend = 'outage';
        nextLastAlertedAt = nowIso;
      } else {
        const lastAlertMs = prevState.last_alerted_at
          ? Date.parse(prevState.last_alerted_at)
          : Number.NaN;
        if (Number.isNaN(lastAlertMs) || nowMs - lastAlertMs >= cooldownMs) {
          alertToSend = 'reminder';
          nextLastAlertedAt = nowIso;
        }
      }
    }
  }

  const nextRow: ServiceHealthStateRow = {
    service_name: WA_WATCHDOG_SERVICE_NAME,
    status: nextStatus,
    consecutive_failures: nextConsecutive,
    last_reported_gateway_status: probe.gatewayStatus,
    last_error: probe.classification === 'healthy' ? null : probe.lastError,
    last_memory_mb: probe.memoryMb ?? prevState.last_memory_mb,
    down_since: nextDownSince,
    last_checked_at: nowIso,
    last_alerted_at: nextLastAlertedAt,
    updated_at: nowIso,
  };

  if (supabase && typeof supabase.from === 'function') {
    try {
      const { error } = await supabase
        .from('service_health_state')
        .upsert(nextRow, { onConflict: 'service_name' });
      if (error) {
        console.warn('[watchdog:wa-gateway] Failed persisting state:', error.message);
      }
    } catch (err) {
      console.warn(
        '[watchdog:wa-gateway] State upsert exception:',
        err instanceof Error ? err.message : 'Unknown error'
      );
    }
  }

  let dispatchResult: AlertDispatchResult | undefined;
  const ownerUserId = env.APP_USER_ID?.trim() || 'monetra-owner';

  if (alertToSend === 'recovery') {
    const recoveryMsg = buildRecoveryAlertMessages({
      downSinceIso: prevState.down_since ?? prevState.last_alerted_at,
      recoveredAtIso: nowIso,
      uptimeSec: probe.uptimeSec,
      memoryMb: probe.memoryMb,
      botState: probe.botState,
    });
    dispatchResult = await dispatchMultiChannelAlert({
      supabase,
      env,
      userId: ownerUserId,
      telegramHtml: recoveryMsg.telegramHtml,
      emailSubject: recoveryMsg.emailSubject,
      emailHtml: recoveryMsg.emailHtml,
      tag: 'wa-watchdog-recovery',
    });
  } else if (
    (alertToSend === 'outage' || alertToSend === 'reminder') &&
    probe.classification !== 'healthy'
  ) {
    const outageMsg = buildOutageAlertMessages({
      isReminder: alertToSend === 'reminder',
      classification: probe.classification,
      reasonSummary: probe.reasonSummary,
      lastError: probe.lastError,
      consecutiveFailures: nextConsecutive,
      memoryMb: probe.memoryMb ?? prevState.last_memory_mb,
      downSinceIso: nextDownSince ?? nowIso,
      checkedAtIso: nowIso,
    });
    dispatchResult = await dispatchMultiChannelAlert({
      supabase,
      env,
      userId: ownerUserId,
      telegramHtml: outageMsg.telegramHtml,
      emailSubject: outageMsg.emailSubject,
      emailHtml: outageMsg.emailHtml,
      tag: `wa-watchdog-${alertToSend}`,
    });
  }

  console.log('[watchdog:wa-gateway]', {
    classification: probe.classification,
    previousStatus,
    currentStatus: nextStatus,
    consecutiveFailures: nextConsecutive,
    alertSent: alertToSend,
  });

  return {
    skipped: false,
    classification: probe.classification,
    previousStatus,
    currentStatus: nextStatus,
    consecutiveFailures: nextConsecutive,
    alertSent: alertToSend,
    ...(dispatchResult ? { dispatchResult } : {}),
  };
}
