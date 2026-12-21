import type { SupabaseClient } from '@supabase/supabase-js';
import { timingSafeEqualStrings } from '../lib/crypto';
import type { Env } from '../types/env';
import {
  fromBase64Url,
  getSecuritySettings,
  getSecuritySettingsStrict,
  hashPin,
  PinPepperConfigError,
  requirePinPepper,
  resetPinLockoutAtomic,
  toBase64Url,
} from './authService';
import { sendPinOtpEmail } from './emailService';

export type PinOtpPurpose =
  | 'reset_pin'
  | 'change_pin'
  | 'change_email_old'
  | 'change_email_new';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function isValidEmailAddress(email: string): boolean {
  const trimmed = email.trim();
  return trimmed.length <= 254 && EMAIL_REGEX.test(trimmed);
}

export async function resolveEffectiveRecoveryEmail(
  supabase: SupabaseClient | null | undefined,
  env: Env,
  userId: string
): Promise<string | null> {
  const settings = await getSecuritySettings(supabase, userId);
  if (settings.recoveryEmail) {
    return settings.recoveryEmail;
  }
  const envEmail = env.RECOVERY_EMAIL?.trim().toLowerCase();
  return envEmail || null;
}

const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const VERIFICATION_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 minutes
const OTP_COOLDOWN_MS = 60 * 1000; // 60 seconds
const OTP_MAX_PER_HOUR = 5;
export const OTP_MAX_PER_DAY = 10;
const OTP_MAX_ATTEMPTS = 5;
const SIX_DIGIT_REGEX = /^\d{6}$/;

function throwOtpRateLimitError(
  rec: { status?: string; retry_after_seconds?: number; retry_at?: string },
  nowMs: number
): void {
  if (rec.status === 'cooldown') {
    const retryAfter = Math.max(1, Math.ceil(Number(rec.retry_after_seconds ?? 60)));
    throw new PinOtpError(
      429,
      `Tunggu ${retryAfter} detik sebelum meminta kode baru.`,
      {
        code: 'OTP_RATE_LIMITED',
        retryAfterSeconds: retryAfter,
        retryAt: rec.retry_at ?? new Date(nowMs + retryAfter * 1000).toISOString(),
      }
    );
  }
  if (rec.status === 'hourly_limit') {
    const retryAfter = Math.max(1, Math.ceil(Number(rec.retry_after_seconds ?? 60)));
    throw new PinOtpError(
      429,
      'Terlalu sering minta kode. Coba lagi nanti ya.',
      {
        code: 'OTP_RATE_LIMITED',
        retryAfterSeconds: retryAfter,
        retryAt: rec.retry_at ?? new Date(nowMs + retryAfter * 1000).toISOString(),
      }
    );
  }
  if (rec.status === 'daily_limit') {
    const retryAfter = Math.max(1, Math.ceil(Number(rec.retry_after_seconds ?? 3600)));
    throw new PinOtpError(
      429,
      'Batas permintaan kode harian tercapai. Coba lagi nanti ya.',
      {
        code: 'OTP_RATE_LIMITED',
        retryAfterSeconds: retryAfter,
        retryAt: rec.retry_at ?? new Date(nowMs + retryAfter * 1000).toISOString(),
      }
    );
  }
}

async function checkLegacyOtpRateLimits(params: {
  supabase: SupabaseClient;
  userId: string;
  purpose: PinOtpPurpose;
  scopeByPurpose: boolean;
  nowMs: number;
}): Promise<void> {
  const { supabase, userId, purpose, scopeByPurpose, nowMs } = params;
  const oneDayAgoIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
  const oneHourAgoMs = nowMs - 60 * 60 * 1000;

  const { data: recentRows, error: recentErr } = await supabase
    .from('pin_otp_codes')
    .select('id, purpose, created_at')
    .eq('user_id', userId)
    .gte('created_at', oneDayAgoIso)
    .order('created_at', { ascending: false });

  if (recentErr) {
    throw new PinOtpError(500, 'Gagal memeriksa riwayat permintaan kode verifikasi.');
  }

  const allDaily = (recentRows ?? []) as Array<{
    id: string;
    purpose?: string;
    created_at: string;
  }>;

  if (allDaily.length >= OTP_MAX_PER_DAY) {
    const oldestDailyMs = Date.parse(allDaily[allDaily.length - 1].created_at);
    const unlockAtMs = oldestDailyMs + 24 * 60 * 60 * 1000;
    const retryAfter = Math.max(1, Math.ceil((unlockAtMs - nowMs) / 1000));
    throw new PinOtpError(
      429,
      'Batas permintaan kode harian tercapai. Coba lagi nanti ya.',
      {
        code: 'OTP_RATE_LIMITED',
        retryAfterSeconds: retryAfter,
        retryAt: new Date(unlockAtMs).toISOString(),
      }
    );
  }

  const recentHour = allDaily.filter((r) => {
    const ts = Date.parse(r.created_at);
    if (!Number.isFinite(ts) || ts < oneHourAgoMs) return false;
    return !scopeByPurpose || !r.purpose || r.purpose === purpose;
  });

  if (recentHour.length > 0) {
    const latestMs = Date.parse(recentHour[0].created_at);
    const elapsedMs = nowMs - latestMs;
    if (elapsedMs < OTP_COOLDOWN_MS) {
      const unlockAtMs = latestMs + OTP_COOLDOWN_MS;
      const retryAfter = Math.max(1, Math.ceil((unlockAtMs - nowMs) / 1000));
      throw new PinOtpError(
        429,
        `Tunggu ${retryAfter} detik sebelum meminta kode baru.`,
        {
          code: 'OTP_RATE_LIMITED',
          retryAfterSeconds: retryAfter,
          retryAt: new Date(unlockAtMs).toISOString(),
        }
      );
    }

    if (recentHour.length >= OTP_MAX_PER_HOUR) {
      const oldestMs = Date.parse(recentHour[recentHour.length - 1].created_at);
      const unlockAtMs = oldestMs + 60 * 60 * 1000;
      const retryAfter = Math.max(1, Math.ceil((unlockAtMs - nowMs) / 1000));
      throw new PinOtpError(
        429,
        'Terlalu sering minta kode. Coba lagi nanti ya.',
        {
          code: 'OTP_RATE_LIMITED',
          retryAfterSeconds: retryAfter,
          retryAt: new Date(unlockAtMs).toISOString(),
        }
      );
    }
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class PinOtpError extends Error {
  readonly status: 400 | 429 | 500 | 503;
  readonly code?: 'OTP_RATE_LIMITED';
  readonly retryAfterSeconds?: number;
  readonly retryAt?: string;
  readonly remainingAttempts?: number;

  constructor(
    status: 400 | 429 | 500 | 503,
    message: string,
    extra?: {
      code?: 'OTP_RATE_LIMITED';
      retryAfterSeconds?: number;
      retryAt?: string;
      remainingAttempts?: number;
    }
  ) {
    super(message);
    this.name = 'PinOtpError';
    this.status = status;
    this.code = extra?.code;
    this.retryAfterSeconds = extra?.retryAfterSeconds;
    this.retryAt = extra?.retryAt;
    this.remainingAttempts = extra?.remainingAttempts;
  }
}

export function isValidSixDigitPin(pin: string): boolean {
  return SIX_DIGIT_REGEX.test(pin);
}

export function maskEmail(email: string): string {
  const trimmed = email.trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0) return '***';
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
}

export function generateSixDigitOtp(): string {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(arr[0] % 1_000_000).padStart(6, '0');
}

export async function hashOtpCode(
  code: string,
  authSecret: string
): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    encoder.encode(`${code}:${authSecret}`)
  );
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function signVerificationHmac(data: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return toBase64Url(new Uint8Array(sig));
}

const OTP_VERIFICATION_HMAC_PREFIX = 'otp-verify:';

export async function signVerificationToken(
  payload: {
    otpId: string;
    userId: string;
    purpose: PinOtpPurpose;
  },
  secret: string,
  nowMs: number = Date.now()
): Promise<string> {
  const exp = Math.floor((nowMs + VERIFICATION_TOKEN_TTL_MS) / 1000);
  const body = { typ: 'otp_verification' as const, ...payload, exp };
  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(body)));
  const sigB64 = await signVerificationHmac(
    `${OTP_VERIFICATION_HMAC_PREFIX}${payloadB64}`,
    secret
  );
  return `${payloadB64}.${sigB64}`;
}

export async function verifyVerificationToken(
  token: string,
  secret: string,
  expectedPurpose: PinOtpPurpose,
  expectedUserId: string,
  nowMs: number = Date.now()
): Promise<{ valid: boolean; otpId?: string }> {
  if (!token || !secret) return { valid: false };
  const parts = token.split('.');
  if (parts.length !== 2) return { valid: false };

  const [payloadB64, providedSig] = parts;
  if (!payloadB64 || !providedSig) return { valid: false };

  const expectedSig = await signVerificationHmac(
    `${OTP_VERIFICATION_HMAC_PREFIX}${payloadB64}`,
    secret
  );
  if (!timingSafeEqualStrings(providedSig, expectedSig)) {
    return { valid: false };
  }

  const bytes = fromBase64Url(payloadB64);
  if (!bytes) return { valid: false };

  try {
    const parsed = JSON.parse(decoder.decode(bytes)) as {
      typ?: string;
      otpId?: string;
      userId?: string;
      purpose?: string;
      exp?: number;
    };
    if (
      parsed.typ !== 'otp_verification' ||
      !parsed.otpId ||
      parsed.userId !== expectedUserId ||
      parsed.purpose !== expectedPurpose ||
      typeof parsed.exp !== 'number' ||
      parsed.exp * 1000 <= nowMs
    ) {
      return { valid: false };
    }
    return { valid: true, otpId: parsed.otpId };
  } catch {
    return { valid: false };
  }
}

export async function requestPinOtp(params: {
  supabase: SupabaseClient;
  env: Env;
  userId: string;
  purpose: PinOtpPurpose;
  nowMs?: number;
}): Promise<{
  ok: true;
  maskedEmail: string;
  expiresInSeconds: number;
  cooldownSeconds: number;
  retryAt: string;
}> {
  const { supabase, env, userId, purpose, nowMs = Date.now() } = params;
  const recoveryEmail = await resolveEffectiveRecoveryEmail(supabase, env, userId);
  const authSecret = env.APP_AUTH_SECRET?.trim();

  if (!recoveryEmail || !authSecret || !env.RESEND_API_KEY?.trim()) {
    throw new PinOtpError(
      500,
      'Layanan pemulihan PIN via email belum dikonfigurasi di server.'
    );
  }

  const nowIso = new Date(nowMs).toISOString();
  const otp = generateSixDigitOtp();
  const codeHash = await hashOtpCode(otp, authSecret);
  const expiresAtIso = new Date(nowMs + OTP_TTL_MS).toISOString();

  let usedAtomicRpc = false;
  if (typeof supabase.rpc === 'function') {
    const { data: rpcData, error: rpcErr } = await supabase.rpc('request_pin_otp_atomic', {
      p_user_id: userId,
      p_purpose: purpose,
      p_code_hash: codeHash,
      p_target_email: null,
      p_expires_at: expiresAtIso,
      p_cooldown_seconds: Math.round(OTP_COOLDOWN_MS / 1000),
      p_max_per_hour: OTP_MAX_PER_HOUR,
      p_max_attempts: OTP_MAX_ATTEMPTS,
      p_now: nowIso,
      p_scope_by_purpose: false,
      p_max_per_day: OTP_MAX_PER_DAY,
    });

    if (rpcErr) {
      if (rpcErr.code !== 'PGRST202') {
        throw new PinOtpError(500, 'Gagal menyimpan kode verifikasi.');
      }
    } else if (rpcData && typeof rpcData === 'object' && 'status' in rpcData) {
      const rec = rpcData as {
        ok?: boolean;
        status?: string;
        retry_after_seconds?: number;
        retry_at?: string;
      };
      throwOtpRateLimitError(rec, nowMs);
      if (rec.ok) {
        usedAtomicRpc = true;
      }
    }
  }

  if (!usedAtomicRpc) {
    await checkLegacyOtpRateLimits({
      supabase,
      userId,
      purpose,
      scopeByPurpose: false,
      nowMs,
    });

    // Invalidate previous unconsumed OTPs for the same purpose
    await supabase
      .from('pin_otp_codes')
      .update({ consumed_at: nowIso })
      .eq('user_id', userId)
      .eq('purpose', purpose)
      .is('consumed_at', null);

    const { error: insertErr } = await supabase.from('pin_otp_codes').insert({
      user_id: userId,
      purpose,
      code_hash: codeHash,
      attempts: 0,
      max_attempts: OTP_MAX_ATTEMPTS,
      expires_at: expiresAtIso,
    });

    if (insertErr) {
      throw new PinOtpError(500, 'Gagal menyimpan kode verifikasi.');
    }
  }

  await sendPinOtpEmail(env, {
    toEmail: recoveryEmail,
    otp,
    purpose,
    expiresMinutes: 10,
  });

  return {
    ok: true,
    maskedEmail: maskEmail(recoveryEmail),
    expiresInSeconds: 600,
    cooldownSeconds: 60,
    retryAt: new Date(nowMs + OTP_COOLDOWN_MS).toISOString(),
  };
}

/**
 * Step 2: Verifies OTP code, marks `verified_at = now()`, and returns a short-lived HMAC verificationToken.
 */
export async function verifyPinOtpStep(params: {
  supabase: SupabaseClient;
  env: Env;
  userId: string;
  purpose: PinOtpPurpose;
  otp: string;
  nowMs?: number;
}): Promise<{
  ok: true;
  verificationToken: string;
  expiresInSeconds: number;
}> {
  const { supabase, env, userId, purpose, otp, nowMs = Date.now() } = params;
  const authSecret = env.APP_AUTH_SECRET?.trim();
  if (!authSecret) {
    throw new PinOtpError(500, 'Autentikasi server belum dikonfigurasi.');
  }

  if (!SIX_DIGIT_REGEX.test(otp.trim())) {
    throw new PinOtpError(400, 'Kode verifikasi harus tepat 6 angka.');
  }

  const providedHash = await hashOtpCode(otp.trim(), authSecret);
  const nowIso = new Date(nowMs).toISOString();

  if (typeof supabase.rpc === 'function') {
    const { data: rpcData, error: rpcErr } = await supabase.rpc('verify_pin_otp_atomic', {
      p_user_id: userId,
      p_purpose: purpose,
      p_provided_hash: providedHash,
      p_now: nowIso,
    });

    if (rpcErr) {
      if (rpcErr.code !== 'PGRST202') {
        throw new PinOtpError(500, 'Gagal memeriksa kode verifikasi.');
      }
    } else if (rpcData && typeof rpcData === 'object' && 'status' in rpcData) {
      const rec = rpcData as {
        ok?: boolean;
        status?: string;
        otp_id?: string;
        remaining_attempts?: number;
      };
      if (rec.status === 'not_found') {
        throw new PinOtpError(
          400,
          'Kode verifikasi tidak ditemukan, sudah dipakai, atau sudah habis waktunya.'
        );
      }
      if (rec.status === 'expired') {
        throw new PinOtpError(400, 'Kode verifikasi sudah habis waktunya. Minta kode baru ya.');
      }
      if (rec.status === 'max_attempts') {
        throw new PinOtpError(
          400,
          'Terlalu banyak percobaan salah. Minta kode verifikasi baru ya.',
          { remainingAttempts: 0 }
        );
      }
      if (rec.status === 'invalid_code') {
        const remainingAttempts = Math.max(0, Number(rec.remaining_attempts ?? 0));
        throw new PinOtpError(
          400,
          `Kode verifikasi salah. Sisa percobaan: ${remainingAttempts}x.`,
          { remainingAttempts }
        );
      }
      if (rec.ok && rec.otp_id) {
        const verificationToken = await signVerificationToken(
          {
            otpId: String(rec.otp_id),
            userId,
            purpose,
          },
          authSecret,
          nowMs
        );
        return {
          ok: true,
          verificationToken,
          expiresInSeconds: 300,
        };
      }
    }
  }

  const { data: activeOtp, error: fetchErr } = await supabase
    .from('pin_otp_codes')
    .select('id, code_hash, attempts, max_attempts, expires_at, verified_at')
    .eq('user_id', userId)
    .eq('purpose', purpose)
    .is('consumed_at', null)
    .is('verified_at', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (fetchErr) {
    throw new PinOtpError(500, 'Gagal memeriksa kode verifikasi.');
  }

  if (!activeOtp) {
    throw new PinOtpError(
      400,
      'Kode verifikasi tidak ditemukan, sudah dipakai, atau sudah habis waktunya.'
    );
  }

  const expiresMs = Date.parse(String(activeOtp.expires_at));
  if (Number.isNaN(expiresMs) || expiresMs <= nowMs) {
    throw new PinOtpError(400, 'Kode verifikasi sudah habis waktunya. Minta kode baru ya.');
  }

  const attempts = Number(activeOtp.attempts ?? 0);
  const maxAttempts = Number(activeOtp.max_attempts ?? OTP_MAX_ATTEMPTS);
  if (attempts >= maxAttempts) {
    throw new PinOtpError(
      400,
      'Terlalu banyak percobaan salah. Minta kode verifikasi baru ya.',
      { remainingAttempts: 0 }
    );
  }

  if (!timingSafeEqualStrings(providedHash, String(activeOtp.code_hash))) {
    const nextAttempts = attempts + 1;
    const remainingAttempts = Math.max(0, maxAttempts - nextAttempts);
    const { data: casRow, error: incErr } = await supabase
      .from('pin_otp_codes')
      .update({ attempts: nextAttempts })
      .eq('id', activeOtp.id)
      .eq('attempts', attempts)
      .select('id')
      .maybeSingle();
    if (incErr) {
      throw new PinOtpError(500, 'Gagal memperbarui status percobaan OTP.');
    }
    if (!casRow) {
      throw new PinOtpError(
        400,
        'Terlalu banyak percobaan bersamaan. Coba lagi atau minta kode baru ya.'
      );
    }
    throw new PinOtpError(
      400,
      `Kode verifikasi salah. Sisa percobaan: ${remainingAttempts}x.`,
      { remainingAttempts }
    );
  }

  const { error: markErr } = await supabase
    .from('pin_otp_codes')
    .update({ verified_at: nowIso })
    .eq('id', activeOtp.id);

  if (markErr) {
    throw new PinOtpError(500, 'Gagal menyimpan status verifikasi.');
  }

  const verificationToken = await signVerificationToken(
    {
      otpId: String(activeOtp.id),
      userId,
      purpose,
    },
    authSecret,
    nowMs
  );

  return {
    ok: true,
    verificationToken,
    expiresInSeconds: 300,
  };
}

/**
 * Step 3: Validates `verificationToken`, checks `verified_at IS NOT NULL AND consumed_at IS NULL`,
 * saves `hashPin(newPin)`, increments `token_version`, and marks `consumed_at = now()`.
 */
export async function confirmPinWithVerificationToken(params: {
  supabase: SupabaseClient;
  env: Env;
  userId: string;
  purpose: PinOtpPurpose;
  verificationToken: string;
  newPin: string;
  nowMs?: number;
}): Promise<{ tokenVersion: number; wasHardLocked: boolean }> {
  const {
    supabase,
    env,
    userId,
    purpose,
    verificationToken,
    newPin,
    nowMs = Date.now(),
  } = params;

  const authSecret = env.APP_AUTH_SECRET?.trim();
  if (!authSecret) {
    throw new PinOtpError(500, 'Autentikasi server belum dikonfigurasi.');
  }

  if (!isValidSixDigitPin(newPin.trim())) {
    throw new PinOtpError(400, 'PIN baru harus tepat 6 digit angka.');
  }

  let pinPepper: string;
  try {
    pinPepper = requirePinPepper(env);
  } catch (err) {
    if (err instanceof PinPepperConfigError) {
      console.error('[auth-security] Fail-closed PIN configuration error:', err.message);
      throw new PinOtpError(
        503,
        'Layanan keamanan sementara tidak tersedia. Coba lagi sebentar ya.'
      );
    }
    throw err;
  }

  const verifiedTok = await verifyVerificationToken(
    verificationToken.trim(),
    authSecret,
    purpose,
    userId,
    nowMs
  );
  if (!verifiedTok.valid || !verifiedTok.otpId) {
    throw new PinOtpError(
      400,
      'Sesi verifikasi sudah habis waktunya. Ulangi dari langkah verifikasi kode ya.'
    );
  }

  const { data: otpRow, error: fetchErr } = await supabase
    .from('pin_otp_codes')
    .select('id, verified_at, consumed_at')
    .eq('id', verifiedTok.otpId)
    .eq('user_id', userId)
    .eq('purpose', purpose)
    .maybeSingle();

  if (fetchErr) {
    throw new PinOtpError(500, 'Gagal memeriksa status verifikasi.');
  }

  if (!otpRow || !otpRow.verified_at || otpRow.consumed_at) {
    throw new PinOtpError(
      400,
      'Kode verifikasi sudah pernah dipakai atau tidak valid.'
    );
  }

  const nowIso = new Date(nowMs).toISOString();
  const consumeQuery = supabase
    .from('pin_otp_codes')
    .update({ consumed_at: nowIso })
    .eq('id', otpRow.id) as unknown as {
      is?: (col: string, val: null) => {
        select?: (cols: string) => {
          maybeSingle?: () => Promise<{ data: unknown; error: unknown }>;
        };
      };
    } & PromiseLike<{ error?: unknown }>;

  if (typeof consumeQuery.is === 'function') {
    const guarded = consumeQuery.is('consumed_at', null);
    if (typeof guarded?.select === 'function') {
      const selected = guarded.select('id');
      if (typeof selected?.maybeSingle === 'function') {
        const { data: consumedRow, error: consumeErr } = await selected.maybeSingle();
        if (consumeErr) {
          throw new PinOtpError(500, 'Gagal memproses kode verifikasi.');
        }
        if (!consumedRow) {
          throw new PinOtpError(
            400,
            'Kode verifikasi sudah pernah dipakai atau tidak valid.'
          );
        }
      } else {
        await (guarded as unknown as PromiseLike<unknown>);
      }
    } else {
      await (guarded as unknown as PromiseLike<unknown>);
    }
  } else {
    await consumeQuery;
  }

  const newPinHash = await hashPin(newPin.trim(), pinPepper);
  let currentSettings;
  try {
    currentSettings = await getSecuritySettingsStrict(supabase, userId);
  } catch {
    throw new PinOtpError(500, 'Gagal membaca konfigurasi keamanan saat ini.');
  }
  const wasHardLockedBeforeReset = currentSettings.isHardLocked;
  const nextVersion = currentSettings.tokenVersion + 1;

  const { error: upsertErr } = await supabase
    .from('app_security_settings')
    .upsert(
      {
        user_id: userId,
        pin_hash: newPinHash,
        token_version: nextVersion,
        pin_updated_at: nowIso,
        updated_at: nowIso,
        failed_pin_attempts: 0,
        pin_locked_until: null,
        pin_lockout_count: 0,
        lockout_level: 0,
        is_hard_locked: false,
        hard_locked_at: null,
        last_failed_pin_at: null,
        last_alert_level: 0,
        last_alert_sent_at: null,
      },
      { onConflict: 'user_id' }
    );

  if (upsertErr) {
    throw new PinOtpError(500, 'Gagal memperbarui PIN baru.');
  }

  const resetInfo = await resetPinLockoutAtomic(supabase, userId);

  return {
    tokenVersion: nextVersion,
    wasHardLocked: wasHardLockedBeforeReset || resetInfo.wasHardLocked,
  };
}

/**
 * Stage 2a of Change Email: validates verified old-email token, checks newEmail format & difference,
 * sends 6-digit OTP to newEmail, and records `target_email` on pin_otp_codes.
 */
export async function requestChangeEmailNewOtp(params: {
  supabase: SupabaseClient;
  env: Env;
  userId: string;
  verificationToken: string;
  newEmail: string;
  nowMs?: number;
}): Promise<{
  ok: true;
  maskedEmail: string;
  expiresInSeconds: number;
  cooldownSeconds: number;
  retryAt: string;
}> {
  const {
    supabase,
    env,
    userId,
    verificationToken,
    newEmail,
    nowMs = Date.now(),
  } = params;
  const authSecret = env.APP_AUTH_SECRET?.trim();
  if (!authSecret || !env.RESEND_API_KEY?.trim()) {
    throw new PinOtpError(
      500,
      'Layanan pengiriman email belum dikonfigurasi di server.'
    );
  }

  const normalizedNewEmail = newEmail.trim().toLowerCase();
  if (!isValidEmailAddress(normalizedNewEmail)) {
    throw new PinOtpError(400, 'Format alamat email baru tidak valid.');
  }

  const verifiedOld = await verifyVerificationToken(
    verificationToken.trim(),
    authSecret,
    'change_email_old',
    userId,
    nowMs
  );
  if (!verifiedOld.valid || !verifiedOld.otpId) {
    throw new PinOtpError(
      400,
      'Sesi verifikasi email lama sudah habis waktunya. Ulangi dari langkah pertama ya.'
    );
  }

  const { data: oldOtpRow, error: oldErr } = await supabase
    .from('pin_otp_codes')
    .select('id, verified_at, consumed_at')
    .eq('id', verifiedOld.otpId)
    .eq('user_id', userId)
    .eq('purpose', 'change_email_old')
    .maybeSingle();

  if (oldErr) {
    throw new PinOtpError(500, 'Gagal memeriksa verifikasi email lama.');
  }
  if (!oldOtpRow || !oldOtpRow.verified_at || oldOtpRow.consumed_at) {
    throw new PinOtpError(
      400,
      'Verifikasi email lama sudah dipakai atau tidak valid.'
    );
  }

  const currentEmail = await resolveEffectiveRecoveryEmail(supabase, env, userId);
  if (currentEmail && currentEmail === normalizedNewEmail) {
    throw new PinOtpError(
      400,
      'Email baru harus berbeda dari email pemulihan saat ini.'
    );
  }

  const nowIso = new Date(nowMs).toISOString();
  const otp = generateSixDigitOtp();
  const codeHash = await hashOtpCode(otp, authSecret);
  const expiresAtIso = new Date(nowMs + OTP_TTL_MS).toISOString();

  let usedAtomicRpc = false;
  if (typeof supabase.rpc === 'function') {
    const { data: rpcData, error: rpcErr } = await supabase.rpc('request_pin_otp_atomic', {
      p_user_id: userId,
      p_purpose: 'change_email_new',
      p_code_hash: codeHash,
      p_target_email: normalizedNewEmail,
      p_expires_at: expiresAtIso,
      p_cooldown_seconds: Math.round(OTP_COOLDOWN_MS / 1000),
      p_max_per_hour: OTP_MAX_PER_HOUR,
      p_max_attempts: OTP_MAX_ATTEMPTS,
      p_now: nowIso,
      p_scope_by_purpose: true,
      p_max_per_day: OTP_MAX_PER_DAY,
    });

    if (rpcErr) {
      if (rpcErr.code !== 'PGRST202') {
        throw new PinOtpError(500, 'Gagal menyimpan kode verifikasi.');
      }
    } else if (rpcData && typeof rpcData === 'object' && 'status' in rpcData) {
      const rec = rpcData as {
        ok?: boolean;
        status?: string;
        retry_after_seconds?: number;
        retry_at?: string;
      };
      throwOtpRateLimitError(rec, nowMs);
      if (rec.ok) {
        usedAtomicRpc = true;
      }
    }
  }

  if (!usedAtomicRpc) {
    await checkLegacyOtpRateLimits({
      supabase,
      userId,
      purpose: 'change_email_new',
      scopeByPurpose: true,
      nowMs,
    });

    await supabase
      .from('pin_otp_codes')
      .update({ consumed_at: nowIso })
      .eq('user_id', userId)
      .eq('purpose', 'change_email_new')
      .is('consumed_at', null);

    const { error: insertErr } = await supabase.from('pin_otp_codes').insert({
      user_id: userId,
      purpose: 'change_email_new',
      target_email: normalizedNewEmail,
      code_hash: codeHash,
      attempts: 0,
      max_attempts: OTP_MAX_ATTEMPTS,
      expires_at: expiresAtIso,
    });

    if (insertErr) {
      throw new PinOtpError(500, 'Gagal menyimpan kode verifikasi.');
    }
  }

  await sendPinOtpEmail(env, {
    toEmail: normalizedNewEmail,
    otp,
    purpose: 'change_email_new',
    expiresMinutes: 10,
  });

  return {
    ok: true,
    maskedEmail: maskEmail(normalizedNewEmail),
    expiresInSeconds: 600,
    cooldownSeconds: 60,
    retryAt: new Date(nowMs + OTP_COOLDOWN_MS).toISOString(),
  };
}

/**
 * Stage 2b of Change Email: verifies both the old-email verification token and the new-email OTP,
 * consumes both OTP rows, and persists `recovery_email` in `app_security_settings`.
 */
export async function confirmChangeEmailNewOtp(params: {
  supabase: SupabaseClient;
  env: Env;
  userId: string;
  verificationToken: string;
  newEmail: string;
  otp: string;
  nowMs?: number;
}): Promise<{ ok: true; maskedEmail: string }> {
  const {
    supabase,
    env,
    userId,
    verificationToken,
    newEmail,
    otp,
    nowMs = Date.now(),
  } = params;
  const authSecret = env.APP_AUTH_SECRET?.trim();
  if (!authSecret) {
    throw new PinOtpError(500, 'Autentikasi server belum dikonfigurasi.');
  }

  const normalizedNewEmail = newEmail.trim().toLowerCase();
  if (!isValidEmailAddress(normalizedNewEmail)) {
    throw new PinOtpError(400, 'Format alamat email baru tidak valid.');
  }
  if (!SIX_DIGIT_REGEX.test(otp.trim())) {
    throw new PinOtpError(400, 'Kode verifikasi harus tepat 6 angka.');
  }

  const verifiedOld = await verifyVerificationToken(
    verificationToken.trim(),
    authSecret,
    'change_email_old',
    userId,
    nowMs
  );
  if (!verifiedOld.valid || !verifiedOld.otpId) {
    throw new PinOtpError(
      400,
      'Sesi verifikasi email lama sudah habis waktunya. Ulangi dari langkah pertama ya.'
    );
  }

  const { data: oldOtpRow, error: oldErr } = await supabase
    .from('pin_otp_codes')
    .select('id, verified_at, consumed_at')
    .eq('id', verifiedOld.otpId)
    .eq('user_id', userId)
    .eq('purpose', 'change_email_old')
    .maybeSingle();

  if (oldErr) {
    throw new PinOtpError(500, 'Gagal memeriksa verifikasi email lama.');
  }
  if (!oldOtpRow || !oldOtpRow.verified_at || oldOtpRow.consumed_at) {
    throw new PinOtpError(
      400,
      'Verifikasi email lama sudah dipakai atau tidak valid.'
    );
  }

  const { data: activeNewOtp, error: newErr } = await supabase
    .from('pin_otp_codes')
    .select('id, code_hash, attempts, max_attempts, expires_at, target_email')
    .eq('user_id', userId)
    .eq('purpose', 'change_email_new')
    .is('consumed_at', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (newErr) {
    throw new PinOtpError(500, 'Gagal memeriksa kode verifikasi email baru.');
  }
  if (!activeNewOtp) {
    throw new PinOtpError(
      400,
      'Kode verifikasi email baru tidak ditemukan atau sudah dipakai.'
    );
  }

  const storedTarget = String(activeNewOtp.target_email ?? '')
    .trim()
    .toLowerCase();
  if (!storedTarget || storedTarget !== normalizedNewEmail) {
    throw new PinOtpError(
      400,
      'Email baru berbeda dengan email yang dikirimi kode. Kirim ulang kode ya.'
    );
  }

  const expiresMs = Date.parse(String(activeNewOtp.expires_at));
  if (Number.isNaN(expiresMs) || expiresMs <= nowMs) {
    throw new PinOtpError(
      400,
      'Kode verifikasi email baru sudah habis waktunya. Minta kode baru ya.'
    );
  }

  const attempts = Number(activeNewOtp.attempts ?? 0);
  const maxAttempts = Number(activeNewOtp.max_attempts ?? OTP_MAX_ATTEMPTS);
  if (attempts >= maxAttempts) {
    throw new PinOtpError(
      400,
      'Terlalu banyak percobaan salah. Minta kode verifikasi baru ya.',
      { remainingAttempts: 0 }
    );
  }

  const providedHash = await hashOtpCode(otp.trim(), authSecret);
  if (!timingSafeEqualStrings(providedHash, String(activeNewOtp.code_hash))) {
    const nextAttempts = attempts + 1;
    const remainingAttempts = Math.max(0, maxAttempts - nextAttempts);
    const { data: casRow, error: incErr } = await supabase
      .from('pin_otp_codes')
      .update({ attempts: nextAttempts })
      .eq('id', activeNewOtp.id)
      .eq('attempts', attempts)
      .select('id')
      .maybeSingle();
    if (incErr) {
      throw new PinOtpError(500, 'Gagal memperbarui status percobaan OTP.');
    }
    if (!casRow) {
      throw new PinOtpError(
        400,
        'Terlalu banyak percobaan bersamaan. Coba lagi atau minta kode baru ya.'
      );
    }
    throw new PinOtpError(
      400,
      `Kode verifikasi salah. Sisa percobaan: ${remainingAttempts}x.`,
      { remainingAttempts }
    );
  }

  const nowIso = new Date(nowMs).toISOString();
  const { data: consumedNew, error: consumeNewErr } = await supabase
    .from('pin_otp_codes')
    .update({ verified_at: nowIso, consumed_at: nowIso })
    .eq('id', activeNewOtp.id)
    .is('consumed_at', null)
    .select('id')
    .maybeSingle();
  if (consumeNewErr) {
    throw new PinOtpError(500, 'Gagal menyimpan status verifikasi email baru.');
  }
  if (!consumedNew) {
    throw new PinOtpError(400, 'Kode verifikasi sudah digunakan. Minta kode baru ya.');
  }

  const { data: consumedOld, error: consumeOldErr } = await supabase
    .from('pin_otp_codes')
    .update({ consumed_at: nowIso })
    .eq('id', oldOtpRow.id)
    .is('consumed_at', null)
    .select('id')
    .maybeSingle();
  if (consumeOldErr) {
    throw new PinOtpError(500, 'Gagal menyimpan status verifikasi email lama.');
  }
  if (!consumedOld) {
    throw new PinOtpError(400, 'Sesi verifikasi sudah digunakan. Mulai ulang proses ganti email ya.');
  }

  let currentSettings;
  try {
    currentSettings = await getSecuritySettingsStrict(supabase, userId);
  } catch {
    throw new PinOtpError(500, 'Gagal membaca konfigurasi keamanan saat ini.');
  }
  const { error: upsertErr } = await supabase
    .from('app_security_settings')
    .upsert(
      {
        user_id: userId,
        pin_hash: currentSettings.pinHash,
        token_version: currentSettings.tokenVersion,
        recovery_email: normalizedNewEmail,
        recovery_email_updated_at: nowIso,
        updated_at: nowIso,
      },
      { onConflict: 'user_id' }
    );

  if (upsertErr) {
    throw new PinOtpError(500, 'Gagal menyimpan email pemulihan baru.');
  }

  return {
    ok: true,
    maskedEmail: maskEmail(normalizedNewEmail),
  };
}
