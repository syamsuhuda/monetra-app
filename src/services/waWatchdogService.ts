import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseAdmin } from '../lib/supabase';
import type { Env } from '../types/env';
import { pingExternalHeartbeat } from './heartbeatService';
import {
  type AlertDispatchResult,
  dispatchMultiChannelAlert,
  formatSecurityTimestampWib,
  sanitizeHeaderField,
} from './securityAlertService';
import { escapeHtml } from './telegramService';

export const WA_WATCHDOG_SERVICE_NAME = 'wa-gateway';
export const SPOTIFY_WATCHDOG_SERVICE_NAME = 'spotify-vps-player';
export const TANDA_WATCHDOG_SERVICE_NAME = 'tanda-pengingat-dashboard';
export const WA_WATCHDOG_CRON_EXPRESSION = '*/15 * * * *';

const DEFAULT_FAIL_THRESHOLD = 2;
const DEFAULT_COOLDOWN_MINUTES = 180;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_SECONDARY_TIMEOUT_MS = 8_000;

export const WATCHDOG_SERVICE_LABELS: Record<string, string> = {
  [WA_WATCHDOG_SERVICE_NAME]: 'WA Gateway',
  [SPOTIFY_WATCHDOG_SERVICE_NAME]: 'Spotify VPS Player',
  [TANDA_WATCHDOG_SERVICE_NAME]: 'Tanda Pengingat Dashboard',
};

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

export type GenericProbeClassification =
  | 'healthy'
  | 'down'
  | 'offline_scheduled';

export interface ServiceWatchdogRunResult {
  service: string;
  skipped: boolean;
  reason?: string;
  classification?: GenericProbeClassification;
  previousStatus?: ServiceHealthStatus;
  currentStatus?: ServiceHealthStatus;
  consecutiveFailures?: number;
  alertSent?: 'outage' | 'reminder' | 'recovery' | null;
  dispatchResult?: AlertDispatchResult;
}

export interface EcosystemWatchdogRunResult {
  waGateway: WaWatchdogRunResult;
  spotifyVpsPlayer: ServiceWatchdogRunResult;
  tandaDashboard: ServiceWatchdogRunResult;
}

export interface WatchdogRunOptions {
  supabaseOverride?: SupabaseClient | null;
  now?: Date;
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

const INLINE_CREDENTIAL_PATTERNS: RegExp[] = [
  /(x-api-key\s*[:=]\s*)([^\s,;]+)/gi,
  /(x-health-token\s*[:=]\s*)([^\s,;]+)/gi,
  /(authorization\s*[:=]\s*bearer\s+)([^\s,;]+)/gi,
  /(api[_-]?key\s*[:=]\s*)([^\s,;]+)/gi,
  /(token\s*[:=]\s*)([^\s,;]+)/gi,
];

/**
 * Strips known env secrets and inline credential patterns before logging, storing, or alerting.
 */
export function scrubSensitiveValues(
  raw: string | null | undefined,
  env: Env
): string | null {
  if (!raw) return null;
  let cleaned = raw;

  const secretCandidates = [
    env.WA_GATEWAY_API_KEY,
    env.TANDA_HEALTH_TOKEN,
    env.WA_GATEWAY_WEBHOOK_SECRET,
    env.TELEGRAM_BOT_TOKEN,
    env.RESEND_API_KEY,
    env.SUPABASE_SERVICE_ROLE_KEY,
    env.APP_AUTH_SECRET,
    env.APP_ACCESS_PIN,
    env.PIN_PEPPER,
    env.WATCHDOG_HEARTBEAT_URL,
    env.RECURRING_BILL_HEARTBEAT_URL,
  ];

  for (const candidate of secretCandidates) {
    const trimmed = candidate?.trim();
    if (trimmed && trimmed.length >= 4 && cleaned.includes(trimmed)) {
      cleaned = cleaned.split(trimmed).join('[REDACTED]');
    }
  }

  for (const pattern of INLINE_CREDENTIAL_PATTERNS) {
    cleaned = cleaned.replace(pattern, '$1[REDACTED]');
  }

  return sanitizeHeaderField(cleaned, 200);
}

/**
 * Safely derives the internal `/health/internal` URL from `WA_GATEWAY_INTERNAL_HEALTH_URL`
 * or by rewriting the path of `WA_GATEWAY_HEALTH_URL`.
 */
export function deriveWaGatewayInternalHealthUrl(
  healthUrl: string | null | undefined,
  explicitInternalUrl?: string | null
): string | null {
  const explicit = explicitInternalUrl?.trim();
  if (explicit) {
    try {
      const parsed = new URL(explicit);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
      return parsed.toString();
    } catch {
      return null;
    }
  }

  const base = healthUrl?.trim();
  if (!base) return null;

  try {
    const parsed = new URL(base);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (/\/health\/internal$/i.test(cleanPath)) {
      parsed.pathname = cleanPath;
    } else if (/\/health$/i.test(cleanPath)) {
      parsed.pathname = cleanPath.replace(/\/health$/i, '/health/internal');
    } else {
      parsed.pathname = `${cleanPath}/health/internal`;
    }
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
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
      : 'Cek VPS via SSH: pm2 status && pm2 logs wa-gateway --lines 30 --nostream';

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

function resolveSupabaseClient(
  env: Env,
  options?: WatchdogRunOptions
): SupabaseClient | null {
  if (options?.supabaseOverride !== undefined) {
    return options.supabaseOverride;
  }
  if (env.SUPABASE_URL?.trim() && env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
    return createSupabaseAdmin(env);
  }
  return null;
}

function makeDefaultHealthyRow(
  serviceName: string,
  nowIso: string
): ServiceHealthStateRow {
  return {
    service_name: serviceName,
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
}

async function readServiceHealthState(
  supabase: SupabaseClient | null,
  serviceName: string,
  nowIso: string,
  env: Env
): Promise<{ ok: true; row: ServiceHealthStateRow } | { ok: false }> {
  const defaultRow = makeDefaultHealthyRow(serviceName, nowIso);
  if (!supabase || typeof supabase.from !== 'function') {
    return { ok: true, row: defaultRow };
  }

  try {
    const { data, error } = await supabase
      .from('service_health_state')
      .select('*')
      .eq('service_name', serviceName)
      .maybeSingle();

    if (error) {
      console.warn(
        `[watchdog:${serviceName}] Failed reading service_health_state:`,
        scrubSensitiveValues(error.message ?? error.code ?? 'DB error', env) ?? 'DB error'
      );
      return { ok: false };
    }

    if (!data) {
      return { ok: true, row: defaultRow };
    }

    const row = data as Partial<ServiceHealthStateRow>;
    return {
      ok: true,
      row: {
        service_name: serviceName,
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
      },
    };
  } catch (err) {
    console.warn(
      `[watchdog:${serviceName}] Failed reading service_health_state:`,
      scrubSensitiveValues(err instanceof Error ? err.message : 'Unknown error', env) ??
        'Unknown error'
    );
    return { ok: false };
  }
}

async function writeServiceHealthState(
  supabase: SupabaseClient | null,
  serviceName: string,
  nextRow: ServiceHealthStateRow,
  env: Env
): Promise<boolean> {
  if (!supabase || typeof supabase.from !== 'function') {
    return true;
  }

  try {
    const { error } = await supabase
      .from('service_health_state')
      .upsert(nextRow, { onConflict: 'service_name' });
    if (error) {
      console.warn(
        `[watchdog:${serviceName}] Failed persisting service_health_state:`,
        scrubSensitiveValues(error.message ?? error.code ?? 'DB error', env) ?? 'DB error'
      );
      return false;
    }
    return true;
  } catch (err) {
    console.warn(
      `[watchdog:${serviceName}] State upsert exception:`,
      scrubSensitiveValues(err instanceof Error ? err.message : 'Unknown error', env) ??
        'Unknown error'
    );
    return false;
  }
}

export function buildServiceAlertMessages(params: {
  serviceName: string;
  kind: 'outage' | 'reminder' | 'recovery';
  detail: string;
  checkedAtIso: string;
  downSinceIso?: string | null;
  consecutiveFailures?: number;
}): {
  telegramHtml: string;
  emailSubject: string;
  emailHtml: string;
} {
  const displayName =
    WATCHDOG_SERVICE_LABELS[params.serviceName] ?? params.serviceName;
  const wibTime = formatSecurityTimestampWib(params.checkedAtIso);
  const isRecovery = params.kind === 'recovery';
  const isReminder = params.kind === 'reminder';

  const emailSubject = isRecovery
    ? `[PULIH] ${displayName} Kembali Normal`
    : `[DOWN] ${displayName} Bermasalah`;

  const statusLabel = isRecovery
    ? 'PULIH'
    : isReminder
      ? 'DOWN (Pengingat)'
      : 'DOWN';
  const downtime = formatDowntimeBetweenIso(
    params.downSinceIso,
    params.checkedAtIso
  );

  const telegramLines = [
    `${isRecovery ? '✅' : isReminder ? '🔁' : '🚨'} <b>${escapeHtml(emailSubject)}</b>`,
    '',
    `• <b>Layanan:</b> ${escapeHtml(displayName)}`,
    `• <b>Status:</b> ${escapeHtml(statusLabel)}`,
    `• <b>Detail:</b> <code>${escapeHtml(params.detail)}</code>`,
    `• <b>Waktu Cek (WIB):</b> ${escapeHtml(wibTime)}`,
  ];

  if (isRecovery || isReminder) {
    telegramLines.push(`• <b>Durasi Down:</b> ${escapeHtml(downtime)}`);
  }
  if (!isRecovery && typeof params.consecutiveFailures === 'number') {
    telegramLines.push(`• <b>Gagal Beruntun:</b> ${params.consecutiveFailures}x`);
  }

  const accentBorder = isRecovery ? '#A7F3D0' : '#FECACA';
  const badgeBg = isRecovery ? '#ECFDF5' : '#FEF2F2';
  const badgeColor = isRecovery ? '#059669' : '#DC2626';
  const detailColor = isRecovery ? '#059669' : '#DC2626';

  const emailRows = [
    `<tr><td style="padding:6px 0;color:#64748B;">Layanan</td><td style="padding:6px 0;font-weight:600;color:#0F172A;">${escapeHtml(displayName)}</td></tr>`,
    `<tr><td style="padding:6px 0;color:#64748B;">Status</td><td style="padding:6px 0;font-weight:600;color:${detailColor};">${escapeHtml(statusLabel)}</td></tr>`,
    `<tr><td style="padding:6px 0;color:#64748B;">Detail</td><td style="padding:6px 0;color:#0F172A;">${escapeHtml(params.detail)}</td></tr>`,
    `<tr><td style="padding:6px 0;color:#64748B;">Waktu Cek (WIB)</td><td style="padding:6px 0;font-weight:600;color:#0F172A;">${escapeHtml(wibTime)}</td></tr>`,
  ];

  if (isRecovery || isReminder) {
    emailRows.push(
      `<tr><td style="padding:6px 0;color:#64748B;">Durasi Down</td><td style="padding:6px 0;font-weight:600;color:${detailColor};">${escapeHtml(downtime)}</td></tr>`
    );
  }
  if (!isRecovery && typeof params.consecutiveFailures === 'number') {
    emailRows.push(
      `<tr><td style="padding:6px 0;color:#64748B;">Gagal Beruntun</td><td style="padding:6px 0;color:#0F172A;">${params.consecutiveFailures}x</td></tr>`
    );
  }

  const emailHtml = `
<!DOCTYPE html>
<html lang="id">
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:24px;background-color:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:520px;margin:0 auto;background:#FFFFFF;border:1px solid ${accentBorder};border-radius:16px;padding:24px;">
    <div style="display:inline-block;padding:5px 12px;border-radius:999px;background:${badgeBg};color:${badgeColor};font-size:12px;font-weight:700;">
      Monetra Health Watchdog
    </div>
    <h1 style="margin:14px 0 8px;font-size:18px;font-weight:700;color:#0F172A;">${escapeHtml(emailSubject)}</h1>
    <table style="width:100%;border-collapse:collapse;font-size:13px;margin:12px 0;">
      ${emailRows.join('\n      ')}
    </table>
  </div>
</body>
</html>`.trim();

  return {
    telegramHtml: telegramLines.join('\n'),
    emailSubject,
    emailHtml,
  };
}

async function evaluateBinaryServiceState(params: {
  env: Env;
  supabase: SupabaseClient | null;
  serviceName: string;
  classification: GenericProbeClassification;
  reportedStatus: string | null;
  detail: string;
  cooldownMinutes: number;
  now: Date;
}): Promise<ServiceWatchdogRunResult> {
  const {
    env,
    supabase,
    serviceName,
    classification,
    reportedStatus,
    cooldownMinutes,
    now,
  } = params;
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const cooldownMs = cooldownMinutes * 60_000;
  const safeDetail = scrubSensitiveValues(params.detail, env) ?? 'Gangguan terdeteksi';

  const readRes = await readServiceHealthState(supabase, serviceName, nowIso, env);
  if (!readRes.ok) {
    return {
      service: serviceName,
      skipped: true,
      reason: 'state_read_failed',
      classification,
      alertSent: null,
    };
  }

  const prevState = readRes.row;
  const previousStatus = prevState.status;

  if (classification === 'offline_scheduled') {
    const preservedStatus: ServiceHealthStatus =
      previousStatus === 'down' ? 'down' : 'healthy';
    const nextRow: ServiceHealthStateRow =
      preservedStatus === 'down'
        ? {
            ...prevState,
            service_name: serviceName,
            status: 'down',
            last_reported_gateway_status: reportedStatus ?? 'offline_scheduled',
            last_checked_at: nowIso,
            updated_at: nowIso,
          }
        : {
            service_name: serviceName,
            status: 'healthy',
            consecutive_failures: 0,
            last_reported_gateway_status: reportedStatus ?? 'offline_scheduled',
            last_error: null,
            last_memory_mb: prevState.last_memory_mb,
            down_since: null,
            last_checked_at: nowIso,
            last_alerted_at: prevState.last_alerted_at,
            updated_at: nowIso,
          };

    const persisted = await writeServiceHealthState(supabase, serviceName, nextRow, env);
    if (!persisted) {
      return {
        service: serviceName,
        skipped: true,
        reason: 'state_write_failed',
        classification,
        previousStatus,
        alertSent: null,
      };
    }

    console.log(`[watchdog:${serviceName}]`, {
      classification,
      previousStatus,
      currentStatus: preservedStatus,
      consecutiveFailures: nextRow.consecutive_failures,
      alertSent: null,
    });

    return {
      service: serviceName,
      skipped: false,
      classification,
      previousStatus,
      currentStatus: preservedStatus,
      consecutiveFailures: nextRow.consecutive_failures,
      alertSent: null,
    };
  }

  let nextStatus: ServiceHealthStatus = 'healthy';
  let nextConsecutive = 0;
  let nextDownSince: string | null = null;
  let nextLastAlertedAt: string | null = prevState.last_alerted_at;
  let alertToSend: 'outage' | 'reminder' | 'recovery' | null = null;

  if (classification === 'healthy') {
    nextStatus = 'healthy';
    nextConsecutive = 0;
    nextDownSince = null;
    if (previousStatus === 'down') {
      alertToSend = 'recovery';
    }
  } else {
    nextStatus = 'down';
    nextConsecutive = prevState.consecutive_failures + 1;
    nextDownSince = prevState.down_since ?? nowIso;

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

  const nextRow: ServiceHealthStateRow = {
    service_name: serviceName,
    status: nextStatus,
    consecutive_failures: nextConsecutive,
    last_reported_gateway_status: reportedStatus,
    last_error: classification === 'healthy' ? null : safeDetail,
    last_memory_mb: prevState.last_memory_mb,
    down_since: nextDownSince,
    last_checked_at: nowIso,
    last_alerted_at: nextLastAlertedAt,
    updated_at: nowIso,
  };

  const persisted = await writeServiceHealthState(supabase, serviceName, nextRow, env);
  if (!persisted) {
    return {
      service: serviceName,
      skipped: true,
      reason: 'state_write_failed',
      classification,
      previousStatus,
      alertSent: null,
    };
  }

  let dispatchResult: AlertDispatchResult | undefined;
  const ownerUserId = env.APP_USER_ID?.trim() || 'monetra-owner';

  if (alertToSend) {
    const alertMsg = buildServiceAlertMessages({
      serviceName,
      kind: alertToSend,
      detail:
        alertToSend === 'recovery'
          ? 'Layanan kembali merespons normal'
          : safeDetail,
      checkedAtIso: nowIso,
      downSinceIso:
        alertToSend === 'recovery'
          ? prevState.down_since ?? prevState.last_alerted_at
          : nextDownSince ?? nowIso,
      consecutiveFailures: nextConsecutive,
    });
    dispatchResult = await dispatchMultiChannelAlert({
      supabase,
      env,
      userId: ownerUserId,
      telegramHtml: alertMsg.telegramHtml,
      emailSubject: alertMsg.emailSubject,
      emailHtml: alertMsg.emailHtml,
      tag: `${serviceName}-${alertToSend}`,
    });
  }

  console.log(`[watchdog:${serviceName}]`, {
    classification,
    previousStatus,
    currentStatus: nextStatus,
    consecutiveFailures: nextConsecutive,
    alertSent: alertToSend,
  });

  return {
    service: serviceName,
    skipped: false,
    classification,
    previousStatus,
    currentStatus: nextStatus,
    consecutiveFailures: nextConsecutive,
    alertSent: alertToSend,
    ...(dispatchResult ? { dispatchResult } : {}),
  };
}

async function evaluateWaGatewayWatchdog(
  env: Env,
  options?: WatchdogRunOptions
): Promise<{ result: WaWatchdogRunResult; httpReachable: boolean }> {
  const cfg = resolveWatchdogConfig(env);
  if (!cfg.healthUrl) {
    return {
      result: { skipped: true, reason: 'WA_GATEWAY_HEALTH_URL not configured' },
      httpReachable: true,
    };
  }

  const now = options?.now ?? new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const cooldownMs = cfg.cooldownMinutes * 60_000;
  const supabase = resolveSupabaseClient(env, options);

  const probe = await probeWaGatewayHealth(cfg.healthUrl, cfg.timeoutMs);
  const httpReachable = probe.httpStatus === 200;
  const scrubbedLastError = scrubSensitiveValues(probe.lastError, env);
  const scrubbedReasonSummary =
    scrubSensitiveValues(probe.reasonSummary, env) ?? 'Gangguan WA Gateway';

  const readRes = await readServiceHealthState(
    supabase,
    WA_WATCHDOG_SERVICE_NAME,
    nowIso,
    env
  );
  if (!readRes.ok) {
    return {
      result: {
        skipped: true,
        reason: 'state_read_failed',
        classification: probe.classification,
        alertSent: null,
      },
      httpReachable,
    };
  }

  const prevState = readRes.row;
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
    last_error: probe.classification === 'healthy' ? null : scrubbedLastError,
    last_memory_mb: probe.memoryMb ?? prevState.last_memory_mb,
    down_since: nextDownSince,
    last_checked_at: nowIso,
    last_alerted_at: nextLastAlertedAt,
    updated_at: nowIso,
  };

  const persisted = await writeServiceHealthState(
    supabase,
    WA_WATCHDOG_SERVICE_NAME,
    nextRow,
    env
  );
  if (!persisted) {
    return {
      result: {
        skipped: true,
        reason: 'state_write_failed',
        classification: probe.classification,
        previousStatus,
        alertSent: null,
      },
      httpReachable,
    };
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
      reasonSummary: scrubbedReasonSummary,
      lastError: scrubbedLastError,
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
    result: {
      skipped: false,
      classification: probe.classification,
      previousStatus,
      currentStatus: nextStatus,
      consecutiveFailures: nextConsecutive,
      alertSent: alertToSend,
      ...(dispatchResult ? { dispatchResult } : {}),
    },
    httpReachable,
  };
}

/**
 * Executes one stateless-safe cron cycle of the external WA Gateway Health Watchdog.
 * Completely opt-in: skips silently when `WA_GATEWAY_HEALTH_URL` is unset/empty.
 */
export async function runWaGatewayWatchdog(
  env: Env,
  options?: WatchdogRunOptions
): Promise<WaWatchdogRunResult> {
  const { result } = await evaluateWaGatewayWatchdog(env, options);
  return result;
}

interface InternalSpotifyPayload {
  spotify?: {
    status?: unknown;
    reason?: unknown;
    lastError?: unknown;
    message?: unknown;
  } | null;
}

/**
 * Monitors `spotify-vps-player` via wa-gateway's private `GET /health/internal` endpoint.
 * Applies cascade suppression when `waGatewayHttpReachable === false` to prevent duplicate outage alerts.
 */
export async function runSpotifyVpsWatchdog(
  env: Env,
  options?: WatchdogRunOptions & { waGatewayHttpReachable?: boolean }
): Promise<ServiceWatchdogRunResult> {
  const apiKey = env.WA_GATEWAY_API_KEY?.trim();
  const internalUrl = deriveWaGatewayInternalHealthUrl(
    env.WA_GATEWAY_HEALTH_URL,
    env.WA_GATEWAY_INTERNAL_HEALTH_URL
  );
  if (!apiKey || !internalUrl) {
    return {
      service: SPOTIFY_WATCHDOG_SERVICE_NAME,
      skipped: true,
      reason: 'WA_GATEWAY_API_KEY or internal health URL not configured',
      alertSent: null,
    };
  }

  if (options?.waGatewayHttpReachable === false) {
    return {
      service: SPOTIFY_WATCHDOG_SERVICE_NAME,
      skipped: true,
      reason: 'cascade_suppressed_wa_gateway_unreachable',
      alertSent: null,
    };
  }

  const cfg = resolveWatchdogConfig(env);
  const timeoutMs = Math.min(cfg.timeoutMs, MAX_SECONDARY_TIMEOUT_MS);
  const now = options?.now ?? new Date();
  const supabase = resolveSupabaseClient(env, options);

  let response: Response;
  try {
    response = await fetch(internalUrl, {
      method: 'GET',
      headers: {
        'Cache-Control': 'no-cache',
        Accept: 'application/json',
        'x-api-key': apiKey,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return {
      service: SPOTIFY_WATCHDOG_SERVICE_NAME,
      skipped: true,
      reason: 'gateway_internal_unreachable',
      alertSent: null,
    };
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    return evaluateBinaryServiceState({
      env,
      supabase,
      serviceName: SPOTIFY_WATCHDOG_SERVICE_NAME,
      classification: 'down',
      reportedStatus: 'unexpected_redirect',
      detail: `Unexpected redirect (HTTP ${response.status})`,
      cooldownMinutes: cfg.cooldownMinutes,
      now,
    });
  }

  if (response.status >= 500) {
    return {
      service: SPOTIFY_WATCHDOG_SERVICE_NAME,
      skipped: true,
      reason: 'gateway_internal_unreachable',
      alertSent: null,
    };
  }

  if (response.status === 401 || response.status === 403) {
    return evaluateBinaryServiceState({
      env,
      supabase,
      serviceName: SPOTIFY_WATCHDOG_SERVICE_NAME,
      classification: 'down',
      reportedStatus: `http_${response.status}`,
      detail: 'Auth API key ke /health/internal ditolak (HTTP 401/403)',
      cooldownMinutes: cfg.cooldownMinutes,
      now,
    });
  }

  if (response.status !== 200) {
    return evaluateBinaryServiceState({
      env,
      supabase,
      serviceName: SPOTIFY_WATCHDOG_SERVICE_NAME,
      classification: 'down',
      reportedStatus: `http_${response.status}`,
      detail: `Endpoint /health/internal mengembalikan HTTP ${response.status}`,
      cooldownMinutes: cfg.cooldownMinutes,
      now,
    });
  }

  const rawText = await response.text().catch(() => '');
  let parsed: InternalSpotifyPayload | null = null;
  if (rawText.trim()) {
    try {
      const json = JSON.parse(rawText) as unknown;
      if (json && typeof json === 'object') {
        parsed = json as InternalSpotifyPayload;
      }
    } catch {
      parsed = null;
    }
  }

  const spotify = parsed?.spotify;
  const spotifyStatus =
    typeof spotify?.status === 'string'
      ? spotify.status.trim().toLowerCase()
      : null;

  if (spotifyStatus === 'disabled') {
    return {
      service: SPOTIFY_WATCHDOG_SERVICE_NAME,
      skipped: true,
      reason: 'spotify_disabled',
      alertSent: null,
    };
  }

  if (spotifyStatus === 'ok') {
    return evaluateBinaryServiceState({
      env,
      supabase,
      serviceName: SPOTIFY_WATCHDOG_SERVICE_NAME,
      classification: 'healthy',
      reportedStatus: 'ok',
      detail: 'Layanan kembali merespons normal',
      cooldownMinutes: cfg.cooldownMinutes,
      now,
    });
  }

  if (spotifyStatus === 'offline_scheduled') {
    return evaluateBinaryServiceState({
      env,
      supabase,
      serviceName: SPOTIFY_WATCHDOG_SERVICE_NAME,
      classification: 'offline_scheduled',
      reportedStatus: 'offline_scheduled',
      detail: 'Di luar jam aktif terjadwal',
      cooldownMinutes: cfg.cooldownMinutes,
      now,
    });
  }

  if (spotifyStatus === 'down') {
    const rawReason =
      (typeof spotify?.reason === 'string' && spotify.reason.trim()) ||
      (typeof spotify?.lastError === 'string' && spotify.lastError.trim()) ||
      (typeof spotify?.message === 'string' && spotify.message.trim()) ||
      'Spotify VPS Player tidak merespons di jam aktif';

    return evaluateBinaryServiceState({
      env,
      supabase,
      serviceName: SPOTIFY_WATCHDOG_SERVICE_NAME,
      classification: 'down',
      reportedStatus: 'down',
      detail: rawReason,
      cooldownMinutes: cfg.cooldownMinutes,
      now,
    });
  }

  return evaluateBinaryServiceState({
    env,
    supabase,
    serviceName: SPOTIFY_WATCHDOG_SERVICE_NAME,
    classification: 'down',
    reportedStatus: spotifyStatus ?? 'invalid_payload',
    detail: 'Payload /health/internal tidak memuat status Spotify yang valid',
    cooldownMinutes: cfg.cooldownMinutes,
    now,
  });
}

interface TandaHealthPayload {
  ok?: unknown;
  status?: unknown;
  error?: unknown;
  reason?: unknown;
  message?: unknown;
  redis?: unknown;
  checks?: Record<string, unknown> | null;
}

/**
 * Monitors `tanda-pengingat-dashboard` via its private Vercel `GET /api/health` endpoint.
 */
export async function runTandaDashboardWatchdog(
  env: Env,
  options?: WatchdogRunOptions
): Promise<ServiceWatchdogRunResult> {
  const healthUrl = env.TANDA_HEALTH_URL?.trim();
  if (!healthUrl) {
    return {
      service: TANDA_WATCHDOG_SERVICE_NAME,
      skipped: true,
      reason: 'TANDA_HEALTH_URL not configured',
      alertSent: null,
    };
  }

  const cfg = resolveWatchdogConfig(env);
  const timeoutMs = Math.min(cfg.timeoutMs, MAX_SECONDARY_TIMEOUT_MS);
  const now = options?.now ?? new Date();
  const supabase = resolveSupabaseClient(env, options);
  const healthToken = env.TANDA_HEALTH_TOKEN?.trim();

  const headers: Record<string, string> = {
    'Cache-Control': 'no-cache',
    Accept: 'application/json',
  };
  if (healthToken) {
    headers['x-health-token'] = healthToken;
  }

  let response: Response;
  try {
    response = await fetch(healthUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const detail =
      err instanceof Error
        ? err.name === 'TimeoutError' || err.name === 'AbortError'
          ? `Timeout (${timeoutMs}ms)`
          : err.message || 'Network error'
        : 'Network error';
    return evaluateBinaryServiceState({
      env,
      supabase,
      serviceName: TANDA_WATCHDOG_SERVICE_NAME,
      classification: 'down',
      reportedStatus: 'network_error',
      detail,
      cooldownMinutes: cfg.cooldownMinutes,
      now,
    });
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    return evaluateBinaryServiceState({
      env,
      supabase,
      serviceName: TANDA_WATCHDOG_SERVICE_NAME,
      classification: 'down',
      reportedStatus: 'unexpected_redirect',
      detail: `Unexpected redirect (HTTP ${response.status})`,
      cooldownMinutes: cfg.cooldownMinutes,
      now,
    });
  }

  const rawText = await response.text().catch(() => '');
  let parsed: TandaHealthPayload | null = null;
  let malformedJson = false;
  if (rawText.trim()) {
    try {
      const json = JSON.parse(rawText) as unknown;
      if (json && typeof json === 'object') {
        parsed = json as TandaHealthPayload;
      } else {
        malformedJson = true;
      }
    } catch {
      malformedJson = true;
    }
  }

  if (response.status === 200 && parsed?.ok === true) {
    return evaluateBinaryServiceState({
      env,
      supabase,
      serviceName: TANDA_WATCHDOG_SERVICE_NAME,
      classification: 'healthy',
      reportedStatus: 'ok',
      detail: 'Layanan kembali merespons normal',
      cooldownMinutes: cfg.cooldownMinutes,
      now,
    });
  }

  const rawPayloadDetail =
    (typeof parsed?.reason === 'string' && parsed.reason.trim()) ||
    (typeof parsed?.error === 'string' && parsed.error.trim()) ||
    (typeof parsed?.message === 'string' && parsed.message.trim()) ||
    (typeof parsed?.status === 'string' && parsed.status.trim()) ||
    null;

  let detail: string;
  let reportedStatus = `http_${response.status}`;

  if (response.status === 401 || response.status === 403) {
    detail = `Token health Tanda ditolak (HTTP ${response.status})`;
    reportedStatus = 'auth_rejected';
  } else if (response.status === 503) {
    const checksRedis =
      parsed?.checks && typeof parsed.checks === 'object'
        ? parsed.checks.redis
        : undefined;
    const mentionsRedis =
      (rawPayloadDetail && /redis/i.test(rawPayloadDetail)) ||
      (typeof parsed?.redis === 'string' && /down|error|fail|unreach/i.test(parsed.redis)) ||
      parsed?.redis === false ||
      checksRedis === false ||
      (typeof checksRedis === 'string' && /down|error|fail|unreach/i.test(checksRedis));
    detail = mentionsRedis
      ? 'Redis tidak terjangkau (HTTP 503)'
      : rawPayloadDetail
        ? `${rawPayloadDetail} (HTTP 503)`
        : 'Layanan tidak tersedia (HTTP 503)';
    reportedStatus = rawPayloadDetail ?? 'http_503';
  } else if (response.status !== 200) {
    detail = rawPayloadDetail
      ? `${rawPayloadDetail} (HTTP ${response.status})`
      : `Endpoint /api/health mengembalikan HTTP ${response.status}`;
  } else if (malformedJson || !parsed) {
    detail = 'Response JSON /api/health tidak valid';
    reportedStatus = 'invalid_json';
  } else {
    detail = rawPayloadDetail || 'Endpoint /api/health mengembalikan ok=false';
    reportedStatus = rawPayloadDetail ?? 'not_ok';
  }

  return evaluateBinaryServiceState({
    env,
    supabase,
    serviceName: TANDA_WATCHDOG_SERVICE_NAME,
    classification: 'down',
    reportedStatus,
    detail,
    cooldownMinutes: cfg.cooldownMinutes,
    now,
  });
}

/**
 * Orchestrates independent health checks for all ecosystem services on the 15-minute cron.
 * Errors or missing config in any single service never block or crash the remaining services.
 */
export async function runEcosystemWatchdog(
  env: Env,
  options?: WatchdogRunOptions
): Promise<EcosystemWatchdogRunResult> {
  const tandaPromise = runTandaDashboardWatchdog(env, options).catch((err) => {
    console.warn(
      `[watchdog:${TANDA_WATCHDOG_SERVICE_NAME}] Unexpected error:`,
      scrubSensitiveValues(err instanceof Error ? err.message : 'Unknown error', env) ??
        'Unknown error'
    );
    return {
      service: TANDA_WATCHDOG_SERVICE_NAME,
      skipped: true,
      reason: 'unexpected_error',
      alertSent: null,
    } satisfies ServiceWatchdogRunResult;
  });

  let waGatewayResult: WaWatchdogRunResult;
  let waGatewayHttpReachable = false;
  try {
    const evaluated = await evaluateWaGatewayWatchdog(env, options);
    waGatewayResult = evaluated.result;
    waGatewayHttpReachable = evaluated.httpReachable;
  } catch (err) {
    console.warn(
      `[watchdog:${WA_WATCHDOG_SERVICE_NAME}] Unexpected error:`,
      scrubSensitiveValues(err instanceof Error ? err.message : 'Unknown error', env) ??
        'Unknown error'
    );
    waGatewayResult = {
      skipped: true,
      reason: 'unexpected_error',
      alertSent: null,
    };
    waGatewayHttpReachable = false;
  }

  const spotifyPromise = runSpotifyVpsWatchdog(env, {
    ...options,
    waGatewayHttpReachable,
  }).catch((err) => {
    console.warn(
      `[watchdog:${SPOTIFY_WATCHDOG_SERVICE_NAME}] Unexpected error:`,
      scrubSensitiveValues(err instanceof Error ? err.message : 'Unknown error', env) ??
        'Unknown error'
    );
    return {
      service: SPOTIFY_WATCHDOG_SERVICE_NAME,
      skipped: true,
      reason: 'unexpected_error',
      alertSent: null,
    } satisfies ServiceWatchdogRunResult;
  });

  const [spotifyVpsPlayer, tandaDashboard] = await Promise.all([
    spotifyPromise,
    tandaPromise,
  ]);

  const hasFatalWatchdogError =
    waGatewayResult.reason === 'unexpected_error' ||
    spotifyVpsPlayer.reason === 'unexpected_error' ||
    tandaDashboard.reason === 'unexpected_error';
  if (!hasFatalWatchdogError) {
    await pingExternalHeartbeat(env.WATCHDOG_HEARTBEAT_URL, 'watchdog');
  }

  return {
    waGateway: waGatewayResult,
    spotifyVpsPlayer,
    tandaDashboard,
  };
}
