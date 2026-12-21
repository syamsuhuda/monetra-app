import type { SupabaseClient } from '@supabase/supabase-js';
import type { Context, Next } from 'hono';
import { timingSafeEqualStrings } from '../lib/crypto';
import { createSupabaseAdmin } from '../lib/supabase';
import type { Env } from '../types/env';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const PBKDF2_ITERATIONS = 100_000;
export const MIN_PIN_PEPPER_LENGTH = 32;
export const PIN_HASH_SCHEME_PEPPERED = 'hmac_pbkdf2_sha256';
export const PIN_HASH_SCHEME_LEGACY = 'pbkdf2_sha256';
export const PIN_MAX_ATTEMPTS = 5;
export const PIN_HARD_LOCK_ATTEMPTS = 20;
export const PIN_LOCKOUT_DURATIONS_MINUTES = {
  1: 5,
  2: 15,
  3: 60,
} as const;
export const PIN_RECOVERY_METHODS = ['passkey', 'otp_email'] as const;

export interface SecuritySettings {
  pinHash: string | null;
  tokenVersion: number;
  recoveryEmail: string | null;
  failedPinAttempts: number;
  pinLockedUntil: string | null;
  pinLockoutCount: number;
  lastFailedPinAt: string | null;
  lockoutLevel: number;
  isHardLocked: boolean;
  hardLockedAt: string | null;
  lastAlertLevel: number;
  lastAlertSentAt: string | null;
}

export interface PinLockStatus {
  pinLocked: boolean;
  lockedUntil: string | null;
  retryAfterSeconds: number;
}

export interface EffectivePinLockStatus {
  isLocked: boolean;
  isHardLocked: boolean;
  lockoutLevel: number;
  failedAttempts: number;
  lockedUntil: string | null;
  retryAfterSeconds: number;
  attemptsUntilNextLockout: number;
  attemptsRemainingBeforeHardLock: number;
  hardLockedAt: string | null;
}

export interface FailedPinAttemptResult {
  isLocked: boolean;
  failedAttempts: number;
  remainingAttempts: number;
  lockedUntil: string | null;
  retryAfterSeconds: number;
  lockoutCount: number;
}

export interface PinFailureAtomicResult {
  isLocked: boolean;
  isHardLocked: boolean;
  lockoutLevel: number;
  failedAttempts: number;
  lockedUntil: string | null;
  retryAfterSeconds: number;
  attemptsUntilNextLockout: number;
  attemptsRemainingBeforeHardLock: number;
  shouldSendAlert: boolean;
  alertLevel: number;
  hardLockedAt: string | null;
}

export interface ResetPinLockoutResult {
  wasHardLocked: boolean;
  previousLockoutLevel: number;
}

export class PinLockoutServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PinLockoutServiceError';
  }
}

export class PinPepperConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PinPepperConfigError';
  }
}

export interface PinVerificationResult {
  valid: boolean;
  needsRehash: boolean;
}

const DEFAULT_SECURITY_SETTINGS: SecuritySettings = {
  pinHash: null,
  tokenVersion: 1,
  recoveryEmail: null,
  failedPinAttempts: 0,
  pinLockedUntil: null,
  pinLockoutCount: 0,
  lastFailedPinAt: null,
  lockoutLevel: 0,
  isHardLocked: false,
  hardLockedAt: null,
  lastAlertLevel: 0,
  lastAlertSentAt: null,
};

export function computePinLockoutMinutes(lockoutLevel: number): number {
  if (lockoutLevel <= 1) return PIN_LOCKOUT_DURATIONS_MINUTES[1];
  if (lockoutLevel === 2) return PIN_LOCKOUT_DURATIONS_MINUTES[2];
  return PIN_LOCKOUT_DURATIONS_MINUTES[3];
}

export function computePinLockStatus(
  pinLockedUntil: string | null | undefined,
  nowMs: number = Date.now()
): PinLockStatus {
  if (!pinLockedUntil) {
    return { pinLocked: false, lockedUntil: null, retryAfterSeconds: 0 };
  }
  const lockedMs = Date.parse(pinLockedUntil);
  if (Number.isNaN(lockedMs) || lockedMs <= nowMs) {
    return { pinLocked: false, lockedUntil: null, retryAfterSeconds: 0 };
  }
  return {
    pinLocked: true,
    lockedUntil: new Date(lockedMs).toISOString(),
    retryAfterSeconds: Math.max(1, Math.ceil((lockedMs - nowMs) / 1000)),
  };
}

export function computeEffectivePinLockStatus(
  settings: Pick<
    SecuritySettings,
    | 'isHardLocked'
    | 'hardLockedAt'
    | 'pinLockedUntil'
    | 'lockoutLevel'
    | 'pinLockoutCount'
    | 'failedPinAttempts'
  >,
  nowMs: number = Date.now()
): EffectivePinLockStatus {
  const failedAttempts = Math.max(0, Math.floor(settings.failedPinAttempts || 0));
  const storedLevel = Math.max(
    0,
    Math.floor(settings.lockoutLevel || settings.pinLockoutCount || 0)
  );

  if (settings.isHardLocked) {
    return {
      isLocked: true,
      isHardLocked: true,
      lockoutLevel: Math.max(4, storedLevel),
      failedAttempts,
      lockedUntil: null,
      retryAfterSeconds: 0,
      attemptsUntilNextLockout: 0,
      attemptsRemainingBeforeHardLock: 0,
      hardLockedAt: settings.hardLockedAt ?? null,
    };
  }

  const tempLock = computePinLockStatus(settings.pinLockedUntil, nowMs);
  if (tempLock.pinLocked && tempLock.lockedUntil) {
    return {
      isLocked: true,
      isHardLocked: false,
      lockoutLevel: Math.max(1, storedLevel),
      failedAttempts,
      lockedUntil: tempLock.lockedUntil,
      retryAfterSeconds: tempLock.retryAfterSeconds,
      attemptsUntilNextLockout: 0,
      attemptsRemainingBeforeHardLock: Math.max(0, PIN_HARD_LOCK_ATTEMPTS - failedAttempts),
      hardLockedAt: null,
    };
  }

  const attemptsUntilNextLockout =
    failedAttempts >= PIN_HARD_LOCK_ATTEMPTS
      ? 0
      : PIN_MAX_ATTEMPTS - (failedAttempts % PIN_MAX_ATTEMPTS);

  return {
    isLocked: false,
    isHardLocked: false,
    lockoutLevel: storedLevel,
    failedAttempts,
    lockedUntil: null,
    retryAfterSeconds: 0,
    attemptsUntilNextLockout,
    attemptsRemainingBeforeHardLock: Math.max(0, PIN_HARD_LOCK_ATTEMPTS - failedAttempts),
    hardLockedAt: null,
  };
}

export function formatPinLockedMessage(retryAfterSeconds: number): string {
  const mins = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  if (mins >= 60) {
    const hours = Math.round(mins / 60);
    return `Terlalu banyak percobaan PIN salah. Coba lagi dalam ${hours} jam.`;
  }
  return `Terlalu banyak percobaan PIN salah. Coba lagi dalam ${mins} menit.`;
}

export function buildPinLockedResponsePayload(params: {
  lockoutLevel: number;
  retryAfterSeconds: number;
  lockedUntil: string;
  attemptsRemainingBeforeHardLock: number;
}) {
  const message = formatPinLockedMessage(params.retryAfterSeconds);
  return {
    ok: false as const,
    error: 'PIN_LOCKED' as const,
    code: 'PIN_LOCKED' as const,
    message,
    lockoutLevel: Math.max(1, params.lockoutLevel),
    retryAfterSeconds: Math.max(1, params.retryAfterSeconds),
    lockedUntil: params.lockedUntil,
    attemptsRemainingBeforeHardLock: Math.max(0, params.attemptsRemainingBeforeHardLock),
  };
}

export function buildPinHardLockedResponsePayload(params: {
  lockoutLevel?: number;
  hardLockedAt?: string | null;
}) {
  return {
    ok: false as const,
    error: 'PIN_HARD_LOCKED' as const,
    code: 'PIN_HARD_LOCKED' as const,
    message:
      'Login PIN dibekukan demi keamanan karena terlalu banyak percobaan salah. Buka kunci menggunakan Passkey atau Reset PIN via Email OTP.',
    isHardLocked: true as const,
    lockoutLevel: Math.max(4, params.lockoutLevel ?? 4),
    hardLockedAt: params.hardLockedAt ?? null,
    recoveryMethods: [...PIN_RECOVERY_METHODS],
  };
}

export function buildInvalidPinResponsePayload(params: {
  attemptsUntilNextLockout: number;
  attemptsRemainingBeforeHardLock: number;
}) {
  const remaining = Math.max(0, params.attemptsUntilNextLockout);
  const untilHardLock = Math.max(0, params.attemptsRemainingBeforeHardLock);
  const message = `PIN salah. Sisa ${remaining} percobaan sebelum terkunci sementara.`;
  return {
    ok: false as const,
    error: message,
    code: 'INVALID_PIN' as const,
    message,
    remainingAttempts: remaining,
    attemptsUntilNextLockout: remaining,
    attemptsRemainingBeforeHardLock: untilHardLock,
    maxAttempts: PIN_MAX_ATTEMPTS,
  };
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function validatePinPepperValue(pepper: string | null | undefined): string {
  if (typeof pepper !== 'string') {
    throw new PinPepperConfigError('PIN pepper is not configured');
  }
  const trimmed = pepper.trim();
  if (trimmed.length < MIN_PIN_PEPPER_LENGTH) {
    throw new PinPepperConfigError(
      `PIN pepper must be at least ${MIN_PIN_PEPPER_LENGTH} characters`
    );
  }
  return trimmed;
}

/**
 * Validates that the dedicated PIN_PEPPER secret is present and long enough.
 * Fails closed without ever falling back to empty string or APP_AUTH_SECRET.
 */
export function requirePinPepper(
  env: Pick<Env, 'PIN_PEPPER'> | null | undefined
): string {
  return validatePinPepperValue(env?.PIN_PEPPER);
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function hmacSha256Raw(keyText: string, data: string): Promise<Uint8Array> {
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(keyText),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', hmacKey, encoder.encode(data));
  return new Uint8Array(sig);
}

async function derivePbkdf2Hex(
  keyBytes: Uint8Array,
  salt: Uint8Array,
  iterations: number
): Promise<string> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    toExactArrayBuffer(keyBytes),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: toExactArrayBuffer(salt),
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );

  return bytesToHex(new Uint8Array(derivedBits));
}

/**
 * Hashes a 6-digit PIN using HMAC-SHA256(PIN_PEPPER, pin) followed by Web Crypto PBKDF2-SHA256
 * with 16-byte random salt and 100,000 iterations.
 */
export async function hashPin(pin: string, pepper: string): Promise<string> {
  const validPepper = validatePinPepperValue(pepper);
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);

  const prehashed = await hmacSha256Raw(validPepper, pin);
  const derivedHex = await derivePbkdf2Hex(prehashed, salt, PBKDF2_ITERATIONS);

  return `${PIN_HASH_SCHEME_PEPPERED}$${PBKDF2_ITERATIONS}$${bytesToHex(salt)}$${derivedHex}`;
}

/**
 * Verifies a PIN against a stored versioned hash (`hmac_pbkdf2_sha256$...` or legacy `pbkdf2_sha256$...`)
 * in constant time. Fails closed with PinPepperConfigError when PIN_PEPPER is missing or too short.
 */
export async function verifyPinHashWithStatus(
  pin: string | null | undefined,
  storedHash: string | null | undefined,
  pepper: string | null | undefined
): Promise<PinVerificationResult> {
  if (!pin || !storedHash) {
    return { valid: false, needsRehash: false };
  }
  const parts = storedHash.split('$');
  if (parts.length !== 4) {
    return { valid: false, needsRehash: false };
  }

  const [scheme, iterStr, saltHex, expectedHex] = parts;
  if (scheme !== PIN_HASH_SCHEME_PEPPERED && scheme !== PIN_HASH_SCHEME_LEGACY) {
    return { valid: false, needsRehash: false };
  }

  const iterations = Number.parseInt(iterStr, 10);
  if (
    !Number.isInteger(iterations) ||
    iterations <= 0 ||
    iterations > PBKDF2_ITERATIONS ||
    String(iterations) !== iterStr
  ) {
    return { valid: false, needsRehash: false };
  }

  const salt = hexToBytes(saltHex);
  if (!salt || !expectedHex || !/^[0-9a-f]+$/i.test(expectedHex)) {
    return { valid: false, needsRehash: false };
  }

  const validPepper = validatePinPepperValue(pepper);

  try {
    const keyBytes =
      scheme === PIN_HASH_SCHEME_PEPPERED
        ? await hmacSha256Raw(validPepper, pin)
        : encoder.encode(pin);
    const actualHex = await derivePbkdf2Hex(keyBytes, salt, iterations);
    const valid = timingSafeEqualStrings(actualHex, expectedHex.toLowerCase());
    return {
      valid,
      needsRehash: valid && scheme === PIN_HASH_SCHEME_LEGACY,
    };
  } catch {
    return { valid: false, needsRehash: false };
  }
}

/**
 * Verifies a PIN against a stored versioned hash in constant time.
 */
export async function verifyPinHash(
  pin: string | null | undefined,
  storedHash: string | null | undefined,
  pepper: string | null | undefined
): Promise<boolean> {
  const result = await verifyPinHashWithStatus(pin, storedHash, pepper);
  return result.valid;
}

/**
 * Best-effort compare-and-swap lazy upgrade from legacy `pbkdf2_sha256$` to `hmac_pbkdf2_sha256$`.
 * Logs structured errors without exposing PIN, pepper, or hashes.
 */
export async function upgradePinHashToPeppered(
  supabase: SupabaseClient,
  userId: string,
  pin: string,
  pepper: string,
  previousHash: string
): Promise<void> {
  try {
    const newPinHash = await hashPin(pin, pepper);
    const nowIso = new Date().toISOString();
    const query = supabase
      .from('app_security_settings')
      .update({
        pin_hash: newPinHash,
        updated_at: nowIso,
      })
      .eq('user_id', userId) as unknown as {
      eq?: (col: string, val: string) => PromiseLike<{ error?: unknown }>;
    } & PromiseLike<{ error?: unknown }>;

    const res =
      typeof query.eq === 'function'
        ? await query.eq('pin_hash', previousHash)
        : await query;

    if (res?.error) {
      console.error('[auth-security] Lazy PIN hash upgrade failed:', {
        code:
          typeof (res.error as { code?: unknown }).code === 'string'
            ? (res.error as { code: string }).code
            : 'ERR',
      });
    }
  } catch (err) {
    console.error('[auth-security] Lazy PIN hash upgrade unexpected error:', {
      name: err instanceof Error ? err.name : 'Error',
    });
  }
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(base64Url: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(base64Url)) return null;
  const padded =
    base64Url.replace(/-/g, '+').replace(/_/g, '/') +
    '==='.slice((base64Url.length + 3) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function signHmacSha256(data: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return toBase64Url(new Uint8Array(sigBuf));
}

/**
 * Verifies the single-user PIN against APP_ACCESS_PIN in constant time.
 */
export function verifyAccessPin(
  providedPin: string | null | undefined,
  expectedPin: string | null | undefined
): boolean {
  if (!providedPin || !expectedPin) return false;
  return timingSafeEqualStrings(providedPin, expectedPin);
}

const SECURITY_SETTINGS_SELECT_COLS =
  'pin_hash, token_version, recovery_email, failed_pin_attempts, pin_locked_until, pin_lockout_count, last_failed_pin_at, lockout_level, is_hard_locked, hard_locked_at, last_alert_level, last_alert_sent_at';

function parseSecuritySettingsRow(data: unknown): SecuritySettings {
  if (!data || typeof data !== 'object') {
    return { ...DEFAULT_SECURITY_SETTINGS };
  }

  const row = data as {
    pin_hash?: string | null;
    token_version?: number | null;
    recovery_email?: string | null;
    failed_pin_attempts?: number | null;
    pin_locked_until?: string | null;
    pin_lockout_count?: number | null;
    last_failed_pin_at?: string | null;
    lockout_level?: number | null;
    is_hard_locked?: boolean | null;
    hard_locked_at?: string | null;
    last_alert_level?: number | null;
    last_alert_sent_at?: string | null;
  };

  const pinLockoutCount =
    typeof row.pin_lockout_count === 'number' && row.pin_lockout_count > 0
      ? Math.floor(row.pin_lockout_count)
      : 0;
  const lockoutLevel =
    typeof row.lockout_level === 'number' && row.lockout_level > 0
      ? Math.floor(row.lockout_level)
      : pinLockoutCount;

  return {
    pinHash: row.pin_hash ? String(row.pin_hash) : null,
    tokenVersion:
      typeof row.token_version === 'number' && row.token_version >= 1
        ? row.token_version
        : 1,
    recoveryEmail:
      typeof row.recovery_email === 'string' && row.recovery_email.trim()
        ? row.recovery_email.trim().toLowerCase()
        : null,
    failedPinAttempts:
      typeof row.failed_pin_attempts === 'number' && row.failed_pin_attempts > 0
        ? Math.floor(row.failed_pin_attempts)
        : 0,
    pinLockedUntil:
      typeof row.pin_locked_until === 'string' && row.pin_locked_until.trim()
        ? row.pin_locked_until.trim()
        : null,
    pinLockoutCount,
    lastFailedPinAt:
      typeof row.last_failed_pin_at === 'string' && row.last_failed_pin_at.trim()
        ? row.last_failed_pin_at.trim()
        : null,
    lockoutLevel,
    isHardLocked: Boolean(row.is_hard_locked),
    hardLockedAt:
      typeof row.hard_locked_at === 'string' && row.hard_locked_at.trim()
        ? row.hard_locked_at.trim()
        : null,
    lastAlertLevel:
      typeof row.last_alert_level === 'number' && row.last_alert_level > 0
        ? Math.floor(row.last_alert_level)
        : 0,
    lastAlertSentAt:
      typeof row.last_alert_sent_at === 'string' && row.last_alert_sent_at.trim()
        ? row.last_alert_sent_at.trim()
        : null,
  };
}

/**
 * Reads security settings (`pin_hash`, `token_version`, `recovery_email`, lockout state) safely;
 * defaults to unlocked defaults when row is absent or Supabase is unavailable.
 */
export async function getSecuritySettings(
  supabase: SupabaseClient | null | undefined,
  userId: string
): Promise<SecuritySettings> {
  try {
    if (!supabase || typeof supabase.from !== 'function') {
      return { ...DEFAULT_SECURITY_SETTINGS };
    }
    const { data, error } = await supabase
      .from('app_security_settings')
      .select(SECURITY_SETTINGS_SELECT_COLS)
      .eq('user_id', userId)
      .maybeSingle();

    if (error || !data) {
      return { ...DEFAULT_SECURITY_SETTINGS };
    }

    return parseSecuritySettingsRow(data);
  } catch {
    return { ...DEFAULT_SECURITY_SETTINGS };
  }
}

/**
 * Fail-closed variant of getSecuritySettings for PIN login brute-force enforcement.
 * Throws PinLockoutServiceError if the security state cannot be verified from Supabase.
 */
export async function getSecuritySettingsStrict(
  supabase: SupabaseClient | null | undefined,
  userId: string
): Promise<SecuritySettings> {
  if (!supabase || typeof supabase.from !== 'function') {
    throw new PinLockoutServiceError('Security storage unavailable');
  }

  const { data, error } = await supabase
    .from('app_security_settings')
    .select(SECURITY_SETTINGS_SELECT_COLS)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw new PinLockoutServiceError(`Security settings query failed: ${error.code ?? 'ERR'}`);
  }

  return parseSecuritySettingsRow(data);
}

/**
 * Authoritative RPC check of PIN lockout status (`check_pin_lockout_status`).
 */
export async function checkPinLockoutStatus(
  supabase: SupabaseClient | null | undefined,
  userId: string
): Promise<EffectivePinLockStatus> {
  if (!supabase || typeof supabase.rpc !== 'function') {
    throw new PinLockoutServiceError('PIN lockout status RPC unavailable');
  }

  const { data, error } = await supabase.rpc('check_pin_lockout_status', {
    p_user_id: userId,
  });

  if (error) {
    throw new PinLockoutServiceError(`PIN lockout status RPC failed: ${error.code ?? 'ERR'}`);
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== 'object') {
    throw new PinLockoutServiceError('PIN lockout status RPC returned empty result');
  }

  const rec = row as {
    is_locked?: boolean;
    is_hard_locked?: boolean;
    lockout_level?: number;
    failed_attempts?: number;
    locked_until?: string | null;
    retry_after_seconds?: number;
    attempts_until_next_lockout?: number;
    attempts_until_hard_lock?: number;
    hard_locked_at?: string | null;
  };

  return {
    isLocked: Boolean(rec.is_locked),
    isHardLocked: Boolean(rec.is_hard_locked),
    lockoutLevel: Math.max(0, Number(rec.lockout_level ?? 0)),
    failedAttempts: Math.max(0, Number(rec.failed_attempts ?? 0)),
    lockedUntil:
      typeof rec.locked_until === 'string' && rec.locked_until.trim()
        ? rec.locked_until.trim()
        : null,
    retryAfterSeconds: Math.max(0, Math.ceil(Number(rec.retry_after_seconds ?? 0))),
    attemptsUntilNextLockout: Math.max(0, Number(rec.attempts_until_next_lockout ?? 0)),
    attemptsRemainingBeforeHardLock: Math.max(0, Number(rec.attempts_until_hard_lock ?? 0)),
    hardLockedAt:
      typeof rec.hard_locked_at === 'string' && rec.hard_locked_at.trim()
        ? rec.hard_locked_at.trim()
        : null,
  };
}

/**
 * Atomically records a failed PIN attempt via Migration 035 RPC `record_pin_failure_atomic`.
 * Fail-closed: throws PinLockoutServiceError on RPC failure so brute-force cannot bypass lockout.
 */
export async function recordPinFailureAtomic(
  supabase: SupabaseClient | null | undefined,
  userId: string,
  meta?: { ip?: string | null; userAgent?: string | null }
): Promise<PinFailureAtomicResult> {
  if (!supabase || typeof supabase.rpc !== 'function') {
    throw new PinLockoutServiceError('PIN lockout RPC unavailable');
  }

  const { data, error } = await supabase.rpc('record_pin_failure_atomic', {
    p_user_id: userId,
    p_ip: meta?.ip ?? null,
    p_user_agent: meta?.userAgent ?? null,
  });

  if (error) {
    throw new PinLockoutServiceError(`PIN lockout RPC failed: ${error.code ?? 'ERR'}`);
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== 'object') {
    throw new PinLockoutServiceError('PIN lockout RPC returned empty result');
  }

  const rec = row as {
    is_locked?: boolean;
    is_hard_locked?: boolean;
    lockout_level?: number;
    failed_attempts?: number;
    locked_until?: string | null;
    retry_after_seconds?: number;
    attempts_until_next_lockout?: number;
    attempts_until_hard_lock?: number;
    should_send_alert?: boolean;
    alert_level?: number;
    hard_locked_at?: string | null;
  };

  return {
    isLocked: Boolean(rec.is_locked),
    isHardLocked: Boolean(rec.is_hard_locked),
    lockoutLevel: Math.max(0, Number(rec.lockout_level ?? 0)),
    failedAttempts: Math.max(0, Number(rec.failed_attempts ?? 0)),
    lockedUntil:
      typeof rec.locked_until === 'string' && rec.locked_until.trim()
        ? rec.locked_until.trim()
        : null,
    retryAfterSeconds: Math.max(0, Math.ceil(Number(rec.retry_after_seconds ?? 0))),
    attemptsUntilNextLockout: Math.max(0, Number(rec.attempts_until_next_lockout ?? 0)),
    attemptsRemainingBeforeHardLock: Math.max(0, Number(rec.attempts_until_hard_lock ?? 0)),
    shouldSendAlert: Boolean(rec.should_send_alert),
    alertLevel: Math.max(0, Number(rec.alert_level ?? 0)),
    hardLockedAt:
      typeof rec.hard_locked_at === 'string' && rec.hard_locked_at.trim()
        ? rec.hard_locked_at.trim()
        : null,
  };
}

/**
 * Legacy wrapper preserved for compatibility with older callers.
 */
export async function recordFailedPinAttempt(
  supabase: SupabaseClient | null | undefined,
  userId: string,
  _maxAttempts: number = PIN_MAX_ATTEMPTS
): Promise<FailedPinAttemptResult> {
  const res = await recordPinFailureAtomic(supabase, userId);
  return {
    isLocked: res.isLocked,
    failedAttempts: res.failedAttempts,
    remainingAttempts: res.attemptsUntilNextLockout,
    lockedUntil: res.lockedUntil,
    retryAfterSeconds: res.retryAfterSeconds,
    lockoutCount: res.lockoutLevel,
  };
}

/**
 * Atomically clears all PIN lockout counters, hard-lock flags, and alert state via
 * Migration 035 RPC `reset_pin_lockout_atomic`.
 * Returns whether the account was previously hard-locked.
 */
export async function resetPinLockoutAtomic(
  supabase: SupabaseClient | null | undefined,
  userId: string
): Promise<ResetPinLockoutResult> {
  if (!supabase || typeof supabase.rpc !== 'function') {
    return { wasHardLocked: false, previousLockoutLevel: 0 };
  }

  const { data, error } = await supabase.rpc('reset_pin_lockout_atomic', {
    p_user_id: userId,
  });
  if (error) {
    console.warn('[auth-security] Failed to reset PIN lockout:', error.code ?? 'ERR');
    return { wasHardLocked: false, previousLockoutLevel: 0 };
  }

  const row = Array.isArray(data) ? data[0] : data;
  const rec = (row ?? {}) as {
    was_hard_locked?: boolean;
    previous_lockout_level?: number;
  };
  return {
    wasHardLocked: Boolean(rec.was_hard_locked),
    previousLockoutLevel: Math.max(0, Number(rec.previous_lockout_level ?? 0)),
  };
}

/**
 * Backward-compatible alias that delegates to `resetPinLockoutAtomic`.
 */
export async function resetPinLockout(
  supabase: SupabaseClient | null | undefined,
  userId: string
): Promise<void> {
  await resetPinLockoutAtomic(supabase, userId);
}

/**
 * Atomically increments `token_version` in `app_security_settings` via Migration 043 RPC
 * `increment_token_version_atomic`, revoking all previously issued stateless bearer tokens.
 * Fail-closed: throws PinLockoutServiceError if the RPC is unavailable or fails.
 */
export async function incrementTokenVersionAtomic(
  supabase: SupabaseClient | null | undefined,
  userId: string
): Promise<number> {
  if (!supabase || typeof supabase.rpc !== 'function') {
    throw new PinLockoutServiceError('Token revocation RPC unavailable');
  }

  const { data, error } = await supabase.rpc('increment_token_version_atomic', {
    p_user_id: userId,
  });

  if (error) {
    throw new PinLockoutServiceError(
      `Token revocation RPC failed: ${error.code ?? 'ERR'}`
    );
  }

  const row = Array.isArray(data) ? data[0] : data;
  const nextVersion =
    row && typeof row === 'object'
      ? Number((row as { token_version?: unknown }).token_version)
      : Number(row);

  if (!Number.isInteger(nextVersion) || nextVersion < 1) {
    throw new PinLockoutServiceError(
      'Token revocation RPC returned invalid token_version'
    );
  }

  return nextVersion;
}

/**
 * Issues a 30-day HMAC-SHA256 signed bearer token using Web Crypto API.
 */
export async function signAuthToken(
  secret: string,
  subject: string = 'monetra-owner',
  nowMs: number = Date.now(),
  ttlSeconds: number = TOKEN_TTL_SECONDS,
  tokenVersion: number = 1
): Promise<{ token: string; expiresAt: string }> {
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + ttlSeconds;
  const payload = { sub: subject, iat, exp, v: tokenVersion };
  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const sigB64 = await signHmacSha256(payloadB64, secret);

  return {
    token: `${payloadB64}.${sigB64}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

/**
 * Verifies an HMAC-SHA256 bearer token signature, expiration timestamp, and optional tokenVersion.
 */
export async function verifyAuthToken(
  token: string | null | undefined,
  secret: string | null | undefined,
  nowMs: number = Date.now(),
  expectedTokenVersion?: number
): Promise<{ valid: boolean; subject?: string; tokenVersion?: number }> {
  if (!token || !secret) return { valid: false };

  const parts = token.split('.');
  if (parts.length !== 2) return { valid: false };

  const [payloadB64, providedSig] = parts;
  if (!payloadB64 || !providedSig) return { valid: false };

  const expectedSig = await signHmacSha256(payloadB64, secret);
  if (!timingSafeEqualStrings(providedSig, expectedSig)) {
    return { valid: false };
  }

  const payloadBytes = fromBase64Url(payloadB64);
  if (!payloadBytes) return { valid: false };

  try {
    const parsed = JSON.parse(decoder.decode(payloadBytes)) as Record<string, unknown>;
    // SEC-C1: Reject cross-protocol OTP verification tokens or malformed payloads
    if (
      'purpose' in parsed ||
      'otpId' in parsed ||
      parsed.typ === 'otp_verification'
    ) {
      return { valid: false };
    }
    if (
      typeof parsed.sub !== 'string' ||
      parsed.sub.trim().length === 0 ||
      typeof parsed.iat !== 'number' ||
      !Number.isFinite(parsed.iat) ||
      typeof parsed.exp !== 'number' ||
      !Number.isFinite(parsed.exp) ||
      typeof parsed.v !== 'number' ||
      !Number.isFinite(parsed.v)
    ) {
      return { valid: false };
    }
    if (parsed.exp * 1000 <= nowMs) {
      return { valid: false };
    }
    const tokenVersion = parsed.v;
    if (
      expectedTokenVersion !== undefined &&
      tokenVersion !== expectedTokenVersion
    ) {
      return { valid: false };
    }
    return { valid: true, subject: parsed.sub, tokenVersion };
  } catch {
    return { valid: false };
  }
}

/**
 * Hono middleware protecting `/api/v1/web/*` endpoints with Authorization: Bearer <token>.
 */
export async function requireWebAuth(
  c: Context<{ Bindings: Env }>,
  next: Next
): Promise<Response | void> {
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const token = authHeader.slice('Bearer '.length).trim();
  const verified = await verifyAuthToken(token, c.env.APP_AUTH_SECRET);
  if (!verified.valid) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  // Revocation check against active token_version in app_security_settings (fail-closed)
  if (c.env.SUPABASE_URL && c.env.SUPABASE_SERVICE_ROLE_KEY) {
    try {
      const supabase = createSupabaseAdmin(c.env);
      const userId =
        verified.subject?.trim() || c.env.APP_USER_ID?.trim() || 'monetra-owner';
      const settings = await getSecuritySettingsStrict(supabase, userId);
      if ((verified.tokenVersion ?? 1) !== settings.tokenVersion) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
    } catch (err) {
      console.error(
        '[auth-security] Fail-closed requireWebAuth security check error:',
        err instanceof Error ? err.message : 'ERR'
      );
      return c.json(
        {
          error:
            'Layanan autentikasi sementara tidak tersedia. Coba lagi sebentar ya.',
        },
        503
      );
    }
  }

  await next();
}
