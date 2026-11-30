import type { SupabaseClient } from '@supabase/supabase-js';
import type { Context } from 'hono';
import type { Env } from '../types/env';
import { formatWibDateAndTime } from '../utils/wibDate';
import { sendSecurityAlertEmail } from './emailService';
import { resolveEffectiveRecoveryEmail } from './pinOtpService';
import { escapeHtml, sendTelegramMessage } from './telegramService';

export interface RequestSecurityMeta {
  ip: string | null;
  country: string | null;
  userAgent: string | null;
}

export type SecurityActionSource =
  | 'Login PWA'
  | 'Backup & Restore'
  | 'Autentikasi PIN';

export interface PinIntrusionAlertParams {
  supabase: SupabaseClient | null | undefined;
  env: Env;
  userId: string;
  alertLevel: number;
  failedAttempts: number;
  isHardLocked: boolean;
  retryAfterSeconds: number;
  source: SecurityActionSource;
  meta: RequestSecurityMeta;
  occurredAtIso?: string;
}

export interface HardLockoutRecoveredAlertParams {
  supabase: SupabaseClient | null | undefined;
  env: Env;
  userId: string;
  recoveryMethod: 'Passkey / Sidik Jari' | 'Reset PIN via Email OTP';
  meta: RequestSecurityMeta;
  occurredAtIso?: string;
}

export interface AlertDispatchResult {
  telegramSent: boolean;
  emailSent: boolean;
}

const MONTH_NAMES_ID = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'Mei',
  'Jun',
  'Jul',
  'Agu',
  'Sep',
  'Okt',
  'Nov',
  'Des',
];

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stripControlChars(input: string, replaceWith: string = ''): string {
  // Remove ASCII control characters (0x00-0x1F, 0x7F) to prevent log/header/HTML injection
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      out += replaceWith;
    } else {
      out += input[i];
    }
  }
  return out;
}

export function sanitizeHeaderField(
  value: string | null | undefined,
  maxLength: number = 160
): string | null {
  if (!value) return null;
  const cleaned = stripControlChars(value, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

export function sanitizeIpField(value: string | null | undefined): string | null {
  if (!value) return null;
  const firstHop = value.split(',')[0] ?? '';
  const cleaned = stripControlChars(firstHop, '').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 64);
}

export function sanitizeCountryCode(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = stripControlChars(value, '').trim().toUpperCase();
  if (!/^[A-Z]{2,3}$/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Extracts sanitized client IP, Cloudflare country code, and truncated User-Agent from a Request.
 */
export function extractRequestSecurityMeta(request: Request): RequestSecurityMeta {
  const cfIp = request.headers.get('cf-connecting-ip');
  const forwarded = request.headers.get('x-forwarded-for');
  const country = request.headers.get('cf-ipcountry');
  const userAgent = request.headers.get('user-agent');

  return {
    ip: sanitizeIpField(cfIp || forwarded),
    country: sanitizeCountryCode(country),
    userAgent: sanitizeHeaderField(userAgent, 160),
  };
}

/**
 * Formats an ISO timestamp deterministically into Indonesian WIB (UTC+7), e.g. `24 Nov 2026, 17:50 WIB`.
 */
export function formatSecurityTimestampWib(
  occurredAtIso: string = new Date().toISOString()
): string {
  const { date, time } = formatWibDateAndTime(occurredAtIso);
  if (!date || !time) return 'Waktu tidak diketahui (WIB)';

  const parts = date.split('-');
  if (parts.length !== 3) return `${date} ${time} WIB`;
  const [year, monthStr, dayStr] = parts;
  const monthIdx = Number.parseInt(monthStr, 10) - 1;
  const monthLabel = MONTH_NAMES_ID[monthIdx] ?? monthStr;
  return `${dayStr} ${monthLabel} ${year}, ${time} WIB`;
}

function formatLocationDisplay(meta: RequestSecurityMeta): string {
  const ip = sanitizeIpField(meta.ip);
  const country = sanitizeCountryCode(meta.country);
  if (ip && country) return `${ip} (${country})`;
  if (ip) return ip;
  if (country) return `Negara ${country}`;
  return 'Tidak diketahui';
}

function formatDeviceDisplay(meta: RequestSecurityMeta): string {
  return sanitizeHeaderField(meta.userAgent, 160) ?? 'Tidak diketahui';
}

function formatLockDurationLabel(
  isHardLocked: boolean,
  retryAfterSeconds: number
): string {
  if (isHardLocked) {
    return 'Dibekukan permanen hingga pemulihan Passkey / Reset PIN OTP';
  }
  const mins = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  if (mins >= 60) {
    const hours = Math.round(mins / 60);
    return `Terkunci sementara ${hours} jam`;
  }
  return `Terkunci sementara ${mins} menit`;
}

export function buildPinIntrusionTelegramHtml(params: {
  alertLevel: number;
  failedAttempts: number;
  isHardLocked: boolean;
  retryAfterSeconds: number;
  source: SecurityActionSource;
  meta: RequestSecurityMeta;
  occurredAtIso?: string;
}): string {
  const wibTime = formatSecurityTimestampWib(params.occurredAtIso);
  const location = formatLocationDisplay(params.meta);
  const device = formatDeviceDisplay(params.meta);
  const lockStatus = formatLockDurationLabel(
    params.isHardLocked,
    params.retryAfterSeconds
  );

  const header = params.isHardLocked || params.alertLevel >= 4
    ? '🛑 <b>KRITIS: Login PIN Monetra Dibekukan</b>'
    : params.alertLevel >= 3
      ? '🚨 <b>Peringatan Keamanan Tinggi — Monetra</b>'
      : `⚠️ <b>Peringatan Keamanan Monetra (Level ${Math.max(1, params.alertLevel)})</b>`;

  const actionAdvice = params.isHardLocked
    ? 'Login menggunakan PIN telah dibekukan otomatis demi melindungi akunmu. Untuk membuka kembali akses, gunakan <b>Passkey / Sidik Jari</b> atau <b>Reset PIN via Email OTP</b>. Jangan bagikan kode OTP kepada siapa pun.'
    : 'Jika aktivitas ini bukan dilakukan olehmu, segera periksa keamanan perangkat dan pertimbangkan untuk mengganti PIN lewat menu Keamanan. Jangan bagikan kode OTP kepada siapa pun.';

  return [
    header,
    '',
    `• <b>Sumber Aksi:</b> ${escapeHtml(params.source)}`,
    `• <b>Percobaan Gagal:</b> ${params.failedAttempts}x berturut-turut`,
    `• <b>Status Kunci:</b> ${escapeHtml(lockStatus)}`,
    `• <b>Waktu:</b> ${escapeHtml(wibTime)}`,
    `• <b>IP / Lokasi:</b> <code>${escapeHtml(location)}</code>`,
    `• <b>Perangkat:</b> <code>${escapeHtml(device)}</code>`,
    '',
    actionAdvice,
  ].join('\n');
}

export function buildPinIntrusionEmailContent(params: {
  alertLevel: number;
  failedAttempts: number;
  isHardLocked: boolean;
  retryAfterSeconds: number;
  source: SecurityActionSource;
  meta: RequestSecurityMeta;
  occurredAtIso?: string;
}): { subject: string; html: string } {
  const wibTime = formatSecurityTimestampWib(params.occurredAtIso);
  const location = formatLocationDisplay(params.meta);
  const device = formatDeviceDisplay(params.meta);
  const lockStatus = formatLockDurationLabel(
    params.isHardLocked,
    params.retryAfterSeconds
  );

  const isCritical = params.isHardLocked || params.alertLevel >= 4;
  const isHigh = !isCritical && params.alertLevel >= 3;

  const badgeBg = isCritical ? '#FEF2F2' : isHigh ? '#FFF7ED' : '#FFFBEB';
  const badgeColor = isCritical ? '#B91C1C' : isHigh ? '#C2410C' : '#B45309';
  const badgeText = isCritical
    ? 'KRITIS • AKUN PIN DIBEKUKAN'
    : isHigh
      ? 'PERINGATAN TINGGI • LEVEL 3'
      : `PERINGATAN KEAMANAN • LEVEL ${Math.max(1, params.alertLevel)}`;

  const title = isCritical
    ? 'Login PIN Monetra Dibekukan Otomatis'
    : `Terdeteksi ${params.failedAttempts}x Percobaan PIN Salah`;

  const subject = isCritical
    ? '[KRITIS] Login PIN Monetra Dibekukan — Deteksi Brute-Force'
    : `[Peringatan Level ${Math.max(1, params.alertLevel)}] ${params.failedAttempts}x Percobaan PIN Salah di Monetra`;

  const guidance = isCritical
    ? 'Login dengan PIN telah dibekukan permanen demi keamanan. Kamu tetap dapat masuk dan memulihkan akun menggunakan <strong>Passkey / Sidik Jari</strong> atau <strong>Reset PIN lewat Email OTP</strong>. Jangan pernah membagikan kode OTP kepada siapa pun.'
    : 'Jika ini bukan kamu, abaikan permintaan akses apa pun, pastikan akun emailmu aman, dan pertimbangkan untuk mengganti PIN Monetra. Jangan pernah membagikan kode OTP kepada siapa pun.';

  const html = `
<!DOCTYPE html>
<html lang="id">
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:24px;background-color:#F7F9FC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:480px;margin:0 auto;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:20px;padding:28px;">
    <div style="display:inline-block;padding:6px 12px;border-radius:999px;background:${badgeBg};color:${badgeColor};font-size:11px;font-weight:700;letter-spacing:0.3px;">
      ${escapeHtml(badgeText)}
    </div>
    <h1 style="margin:16px 0 8px;font-size:20px;font-weight:700;color:#0F172A;">${escapeHtml(title)}</h1>
    <p style="margin:0 0 18px;font-size:14px;line-height:1.5;color:#475569;">
      Sistem keamanan Monetra mendeteksi percobaan memasukkan PIN yang salah berulang kali pada akunmu.
    </p>
    <div style="margin:16px 0;padding:16px;border-radius:14px;background:#F8FAFC;border:1px solid #E2E8F0;font-size:13px;line-height:1.7;color:#1E293B;">
      <div><strong>Sumber Aksi:</strong> ${escapeHtml(params.source)}</div>
      <div><strong>Total Gagal:</strong> ${params.failedAttempts}x percobaan</div>
      <div><strong>Status Kunci:</strong> ${escapeHtml(lockStatus)}</div>
      <div><strong>Waktu:</strong> ${escapeHtml(wibTime)}</div>
      <div><strong>IP / Lokasi:</strong> <span style="font-family:monospace;">${escapeHtml(location)}</span></div>
      <div><strong>Perangkat:</strong> <span style="font-family:monospace;word-break:break-word;">${escapeHtml(device)}</span></div>
    </div>
    <p style="margin:16px 0 0;font-size:13px;line-height:1.6;color:#475569;">
      ${guidance}
    </p>
  </div>
</body>
</html>`.trim();

  return { subject, html };
}

export function buildHardLockoutRecoveredTelegramHtml(params: {
  recoveryMethod: 'Passkey / Sidik Jari' | 'Reset PIN via Email OTP';
  meta: RequestSecurityMeta;
  occurredAtIso?: string;
}): string {
  const wibTime = formatSecurityTimestampWib(params.occurredAtIso);
  const location = formatLocationDisplay(params.meta);
  const device = formatDeviceDisplay(params.meta);

  return [
    '🔓 <b>Akses PIN Monetra Berhasil Dipulihkan</b>',
    '',
    `• <b>Metode Pemulihan:</b> ${escapeHtml(params.recoveryMethod)}`,
    `• <b>Waktu:</b> ${escapeHtml(wibTime)}`,
    `• <b>IP / Lokasi:</b> <code>${escapeHtml(location)}</code>`,
    `• <b>Perangkat:</b> <code>${escapeHtml(device)}</code>`,
    '',
    'Status pembekuan PIN (Hard Lockout) telah dibuka kembali. Jika ini bukan kamu, segera ganti PIN dan periksa keamanan emailmu.',
  ].join('\n');
}

export function buildHardLockoutRecoveredEmailContent(params: {
  recoveryMethod: 'Passkey / Sidik Jari' | 'Reset PIN via Email OTP';
  meta: RequestSecurityMeta;
  occurredAtIso?: string;
}): { subject: string; html: string } {
  const wibTime = formatSecurityTimestampWib(params.occurredAtIso);
  const location = formatLocationDisplay(params.meta);
  const device = formatDeviceDisplay(params.meta);

  const subject = '[Monetra] Akses PIN Berhasil Dipulihkan dari Hard Lockout';
  const html = `
<!DOCTYPE html>
<html lang="id">
<head><meta charset="utf-8" /></head>
<body style="margin:0;padding:24px;background-color:#F7F9FC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:480px;margin:0 auto;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:20px;padding:28px;">
    <div style="display:inline-block;padding:6px 12px;border-radius:999px;background:#ECFDF5;color:#047857;font-size:11px;font-weight:700;">
      MONETRA SECURITY • PEMULIHAN AKUN
    </div>
    <h1 style="margin:16px 0 8px;font-size:20px;font-weight:700;color:#0F172A;">Akses PIN Berhasil Dipulihkan</h1>
    <p style="margin:0 0 18px;font-size:14px;line-height:1.5;color:#475569;">
      Pembekuan login PIN (Hard Lockout) pada akun Monetra kamu telah dibuka kembali.
    </p>
    <div style="margin:16px 0;padding:16px;border-radius:14px;background:#F8FAFC;border:1px solid #E2E8F0;font-size:13px;line-height:1.7;color:#1E293B;">
      <div><strong>Metode:</strong> ${escapeHtml(params.recoveryMethod)}</div>
      <div><strong>Waktu:</strong> ${escapeHtml(wibTime)}</div>
      <div><strong>IP / Lokasi:</strong> <span style="font-family:monospace;">${escapeHtml(location)}</span></div>
      <div><strong>Perangkat:</strong> <span style="font-family:monospace;word-break:break-word;">${escapeHtml(device)}</span></div>
    </div>
    <p style="margin:16px 0 0;font-size:13px;line-height:1.6;color:#475569;">
      Jika tindakan pemulihan ini bukan dilakukan olehmu, segera ganti PIN dan amankan akun email pemulihanmu.
    </p>
  </div>
</body>
</html>`.trim();

  return { subject, html };
}

/**
 * Resolves the owner's Telegram chat_id from `public.users` (if linked) or `env.ALLOWED_TELEGRAM_IDS`.
 * Never throws so alert dispatching remains 100% fail-safe.
 */
export async function resolveOwnerTelegramChatId(
  supabase: SupabaseClient | null | undefined,
  env: Pick<Env, 'ALLOWED_TELEGRAM_IDS'>,
  userId: string
): Promise<string | null> {
  if (supabase && typeof supabase.from === 'function') {
    try {
      if (UUID_REGEX.test(userId)) {
        const { data } = await supabase
          .from('users')
          .select('telegram_chat_id')
          .eq('id', userId)
          .maybeSingle();
        const chatId = (data as { telegram_chat_id?: number | string | null } | null)
          ?.telegram_chat_id;
        if (chatId !== null && chatId !== undefined && /^-?\d+$/.test(String(chatId).trim())) {
          return String(chatId).trim();
        }
      }

      const fallbackQuery = supabase
        .from('users')
        .select('telegram_chat_id') as unknown as {
        not?: (col: string, op: string, val: unknown) => {
          limit?: (n: number) => {
            maybeSingle?: () => Promise<{ data: unknown; error: unknown }>;
          };
        };
      };
      if (typeof fallbackQuery?.not === 'function') {
        const { data } = await fallbackQuery
          .not('telegram_chat_id', 'is', null)
          .limit!(1)
          .maybeSingle!();
        const chatId = (data as { telegram_chat_id?: number | string | null } | null)
          ?.telegram_chat_id;
        if (chatId !== null && chatId !== undefined && /^-?\d+$/.test(String(chatId).trim())) {
          return String(chatId).trim();
        }
      }
    } catch {
      // Ignore DB lookup errors and fall back to env.ALLOWED_TELEGRAM_IDS
    }
  }

  const rawAllowed = env.ALLOWED_TELEGRAM_IDS?.trim();
  if (rawAllowed) {
    for (const part of rawAllowed.split(',')) {
      const candidate = part.trim();
      if (/^-?\d+$/.test(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

async function resolveOwnerEmailSafe(
  supabase: SupabaseClient | null | undefined,
  env: Env,
  userId: string
): Promise<string | null> {
  try {
    if (supabase && typeof supabase.from === 'function') {
      const resolved = await resolveEffectiveRecoveryEmail(supabase, env, userId);
      if (resolved) return resolved;
    }
  } catch {
    // Fallback to env RECOVERY_EMAIL
  }
  const envEmail = env.RECOVERY_EMAIL?.trim().toLowerCase();
  return envEmail && envEmail.includes('@') ? envEmail : null;
}

export async function dispatchMultiChannelAlert(params: {
  supabase: SupabaseClient | null | undefined;
  env: Env;
  userId: string;
  telegramHtml: string;
  emailSubject: string;
  emailHtml: string;
  tag: string;
}): Promise<AlertDispatchResult> {
  const { supabase, env, userId, telegramHtml, emailSubject, emailHtml, tag } = params;

  const [telegramResult, emailResult] = await Promise.allSettled([
    (async (): Promise<boolean> => {
      if (!env.TELEGRAM_BOT_TOKEN?.trim()) return false;
      const chatId = await resolveOwnerTelegramChatId(supabase, env, userId);
      if (!chatId) return false;
      await sendTelegramMessage(env, chatId, telegramHtml);
      return true;
    })(),
    (async (): Promise<boolean> => {
      if (!env.RESEND_API_KEY?.trim()) return false;
      const toEmail = await resolveOwnerEmailSafe(supabase, env, userId);
      if (!toEmail) return false;
      await sendSecurityAlertEmail(env, {
        toEmail,
        subject: emailSubject,
        html: emailHtml,
      });
      return true;
    })(),
  ]);

  if (telegramResult.status === 'rejected') {
    console.warn(`[security-alert:${tag}] Telegram alert delivery failed`);
  }
  if (emailResult.status === 'rejected') {
    console.warn(`[security-alert:${tag}] Email alert delivery failed`);
  }

  return {
    telegramSent: telegramResult.status === 'fulfilled' && telegramResult.value,
    emailSent: emailResult.status === 'fulfilled' && emailResult.value,
  };
}

/**
 * Dispatches real-time intrusion alert to Telegram & Email when lockout escalates to Level 1..4.
 * Non-throwing and zero secret leakage.
 */
export async function dispatchPinIntrusionAlert(
  params: PinIntrusionAlertParams
): Promise<AlertDispatchResult> {
  const occurredAtIso = params.occurredAtIso ?? new Date().toISOString();
  const telegramHtml = buildPinIntrusionTelegramHtml({
    alertLevel: params.alertLevel,
    failedAttempts: params.failedAttempts,
    isHardLocked: params.isHardLocked,
    retryAfterSeconds: params.retryAfterSeconds,
    source: params.source,
    meta: params.meta,
    occurredAtIso,
  });
  const email = buildPinIntrusionEmailContent({
    alertLevel: params.alertLevel,
    failedAttempts: params.failedAttempts,
    isHardLocked: params.isHardLocked,
    retryAfterSeconds: params.retryAfterSeconds,
    source: params.source,
    meta: params.meta,
    occurredAtIso,
  });

  return dispatchMultiChannelAlert({
    supabase: params.supabase,
    env: params.env,
    userId: params.userId,
    telegramHtml,
    emailSubject: email.subject,
    emailHtml: email.html,
    tag: `level-${params.alertLevel}`,
  });
}

/**
 * Dispatches short confirmation alert to Telegram & Email when an account recovers from Hard Lockout.
 * Non-throwing and zero secret leakage.
 */
export async function dispatchHardLockoutRecoveredAlert(
  params: HardLockoutRecoveredAlertParams
): Promise<AlertDispatchResult> {
  const occurredAtIso = params.occurredAtIso ?? new Date().toISOString();
  const telegramHtml = buildHardLockoutRecoveredTelegramHtml({
    recoveryMethod: params.recoveryMethod,
    meta: params.meta,
    occurredAtIso,
  });
  const email = buildHardLockoutRecoveredEmailContent({
    recoveryMethod: params.recoveryMethod,
    meta: params.meta,
    occurredAtIso,
  });

  return dispatchMultiChannelAlert({
    supabase: params.supabase,
    env: params.env,
    userId: params.userId,
    telegramHtml,
    emailSubject: email.subject,
    emailHtml: email.html,
    tag: 'recovery',
  });
}

/**
 * Runs a background security notification non-blockingly via Cloudflare Workers `executionCtx.waitUntil`,
 * with a safe fire-and-forget fallback for test environments where `executionCtx` is not attached.
 */
export function scheduleBackgroundSecurityTask(
  c: Context<{ Bindings: Env }>,
  task: Promise<unknown>
): void {
  const safeTask = task.catch(() => {
    // Already logged inside dispatch helper; never cause unhandled rejection
  });
  try {
    c.executionCtx.waitUntil(safeTask);
  } catch {
    void safeTask;
  }
}
