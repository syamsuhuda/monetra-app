import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { createSupabaseAdmin } from '../lib/supabase';
import {
  buildInvalidPinResponsePayload,
  buildPinHardLockedResponsePayload,
  buildPinLockedResponsePayload,
  computeEffectivePinLockStatus,
  getSecuritySettings,
  getSecuritySettingsStrict,
  incrementTokenVersionAtomic,
  PIN_RECOVERY_METHODS,
  PinLockoutServiceError,
  PinPepperConfigError,
  recordPinFailureAtomic,
  requirePinPepper,
  requireWebAuth,
  resetPinLockoutAtomic,
  signAuthToken,
  upgradePinHashToPeppered,
  verifyAccessPin,
  verifyPinHashWithStatus,
} from '../services/authService';
import { verifyStepUpPin } from '../services/backupService';
import {
  confirmChangeEmailNewOtp,
  confirmPinWithVerificationToken,
  maskEmail,
  PinOtpError,
  requestChangeEmailNewOtp,
  requestPinOtp,
  verifyPinOtpStep,
} from '../services/pinOtpService';
import {
  dispatchHardLockoutRecoveredAlert,
  dispatchPinIntrusionAlert,
  extractRequestSecurityMeta,
  scheduleBackgroundSecurityTask,
} from '../services/securityAlertService';
import {
  createAuthenticationOptions,
  createRegistrationOptions,
  deleteAllWebAuthnCredentials,
  getWebAuthnStatus,
  resolveWebAuthnUserId,
  verifyAndSaveRegistration,
  verifyAuthenticationAndIssueToken,
  verifyAuthenticationForStepUp,
  WebAuthnError,
} from '../services/webauthnService';
import type { Env } from '../types/env';

export const authRoutes = new Hono<{ Bindings: Env }>();

const MAX_AUTH_JSON_BODY_BYTES = 64 * 1024; // 64 KB

authRoutes.use('/auth/*', async (c, next) => {
  if (['POST', 'PUT', 'PATCH'].includes(c.req.method)) {
    const cl = c.req.header('content-length');
    if (cl) {
      const declared = Number.parseInt(cl, 10);
      if (Number.isFinite(declared) && declared > MAX_AUTH_JSON_BODY_BYTES) {
        return c.json({ error: 'Payload Too Large' }, 413);
      }
    }
    // Clone and measure body byte length safely so downstream c.req.json() still works
    try {
      const cloned = c.req.raw.clone();
      const buf = await cloned.arrayBuffer();
      if (buf.byteLength > MAX_AUTH_JSON_BODY_BYTES) {
        return c.json({ error: 'Payload Too Large' }, 413);
      }
    } catch {
      // Fall through if request has no cloneable body
    }
  }
  await next();
});

const LoginSchema = z.object({
  pin: z.string().trim().regex(/^\d{6}$/, 'PIN harus tepat 6 digit angka.'),
});

const PinOtpVerifySchema = z.object({
  otp: z.string().trim().regex(/^\d{6}$/, 'Kode verifikasi harus tepat 6 angka.'),
});

const PinOtpConfirmSchema = z.object({
  verificationToken: z.string().trim().min(1, 'Sesi verifikasi wajib diisi.'),
  newPin: z.string().trim().regex(/^\d{6}$/, 'PIN baru harus tepat 6 angka.'),
});

const ChangeEmailRequestNewSchema = z.object({
  verificationToken: z.string().trim().min(1, 'Sesi verifikasi email lama wajib diisi.'),
  newEmail: z.string().trim().email('Format alamat email baru tidak valid.'),
});

const ChangeEmailConfirmNewSchema = z.object({
  verificationToken: z.string().trim().min(1, 'Sesi verifikasi email lama wajib diisi.'),
  newEmail: z.string().trim().email('Format alamat email baru tidak valid.'),
  otp: z.string().trim().regex(/^\d{6}$/, 'Kode verifikasi harus tepat 6 angka.'),
});

const LogoutAllSchema = z
  .object({
    pin: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'PIN harus tepat 6 digit angka.')
      .optional(),
    webauthnResponse: z.unknown().optional(),
  })
  .superRefine((data, ctx) => {
    const hasPin = Boolean(data.pin);
    const hasWebAuthn = data.webauthnResponse !== undefined && data.webauthnResponse !== null;
    if (hasPin === hasWebAuthn) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Pilih verifikasi PIN atau sidik jari untuk keluar dari semua perangkat.',
      });
    }
  });

function handlePinOtpError(c: Context<{ Bindings: Env }>, err: unknown) {
  if (err instanceof PinOtpError) {
    if (err.status === 429 && err.retryAfterSeconds !== undefined) {
      c.header('Retry-After', String(err.retryAfterSeconds));
    }
    return c.json(
      {
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: err.retryAfterSeconds }
          : {}),
        ...(err.retryAt ? { retryAt: err.retryAt } : {}),
        ...(err.remainingAttempts !== undefined
          ? { remainingAttempts: err.remainingAttempts }
          : {}),
      },
      err.status
    );
  }
  console.error('[pin-otp] Unexpected error:', err);
  return c.json({ error: 'Terjadi kesalahan pada layanan keamanan PIN.' }, 500);
}

function handleWebAuthnError(c: Context<{ Bindings: Env }>, err: unknown) {
  if (err instanceof WebAuthnError) {
    return c.json({ error: err.message }, err.status);
  }
  console.error('[webauthn] Unexpected error:', err);
  return c.json({ error: 'Ada gangguan sebentar pada layanan sidik jari.' }, 500);
}

/**
 * GET /api/v1/auth/status (Public)
 * Returns public login capabilities (WebAuthn availability + active PIN lockout countdown).
 */
authRoutes.get('/auth/status', async (c) => {
  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const [settings, webauthnStatus] = await Promise.all([
      getSecuritySettings(supabase, userId),
      getWebAuthnStatus(supabase, userId).catch(() => ({ enabled: false, count: 0 })),
    ]);
    const lockStatus = computeEffectivePinLockStatus(settings);
    return c.json(
      {
        webauthnEnabled: webauthnStatus.enabled,
        webauthnCount: webauthnStatus.count,
        pinLocked: lockStatus.isLocked,
        isHardLocked: lockStatus.isHardLocked,
        lockoutLevel: lockStatus.lockoutLevel,
        lockedUntil: lockStatus.lockedUntil,
        retryAfterSeconds: lockStatus.retryAfterSeconds,
        attemptsRemainingBeforeHardLock: lockStatus.attemptsRemainingBeforeHardLock,
        ...(lockStatus.isHardLocked
          ? { recoveryMethods: [...PIN_RECOVERY_METHODS] }
          : {}),
      },
      200
    );
  } catch (err) {
    console.error('[auth-status] Unexpected error:', err);
    return c.json({ error: 'Gagal memeriksa status login.' }, 500);
  }
});

/**
 * POST /api/v1/auth/login
 * Verifies single-user 6-digit PIN with atomic persistent lockout (AUD-07)
 * and constant-time comparison, returning a 30-day HMAC-SHA256 token.
 */
authRoutes.post('/auth/login', async (c) => {
  if (!c.env.APP_AUTH_SECRET || !c.env.SUPABASE_URL || !c.env.SUPABASE_SERVICE_ROLE_KEY) {
    return c.json(
      { error: 'Authentication is not configured on server' },
      500
    );
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const parsed = LoginSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: parsed.error.issues[0]?.message ?? 'PIN harus tepat 6 digit angka.' },
      400
    );
  }

  const subject = c.env.APP_USER_ID?.trim() || 'monetra-owner';
  const supabase = createSupabaseAdmin(c.env);

  let settings;
  try {
    settings = await getSecuritySettingsStrict(supabase, subject);
  } catch (err) {
    if (err instanceof PinLockoutServiceError) {
      console.error('[auth-security] Fail-closed lockout check error:', err.message);
      return c.json(
        { error: 'Layanan keamanan sementara tidak tersedia. Coba lagi sebentar ya.' },
        503
      );
    }
    throw err;
  }

  const reqMeta = extractRequestSecurityMeta(c.req.raw);

  // Pre-check Hard Lockout & Temporary Lockout BEFORE verifying PIN hash and WITHOUT incrementing counter
  const preLockStatus = computeEffectivePinLockStatus(settings);
  if (preLockStatus.isHardLocked) {
    return c.json(
      buildPinHardLockedResponsePayload({
        lockoutLevel: preLockStatus.lockoutLevel,
        hardLockedAt: preLockStatus.hardLockedAt,
      }),
      423
    );
  }
  if (preLockStatus.isLocked && preLockStatus.lockedUntil) {
    c.header('Retry-After', String(preLockStatus.retryAfterSeconds));
    return c.json(
      buildPinLockedResponsePayload({
        lockoutLevel: preLockStatus.lockoutLevel,
        retryAfterSeconds: preLockStatus.retryAfterSeconds,
        lockedUntil: preLockStatus.lockedUntil,
        attemptsRemainingBeforeHardLock: preLockStatus.attemptsRemainingBeforeHardLock,
      }),
      423
    );
  }

  let isPinValid = false;
  let needsRehash = false;
  let validPepper: string | null = null;
  if (settings.pinHash) {
    try {
      validPepper = requirePinPepper(c.env);
      const verifyRes = await verifyPinHashWithStatus(
        parsed.data.pin,
        settings.pinHash,
        validPepper
      );
      isPinValid = verifyRes.valid;
      needsRehash = verifyRes.needsRehash;
    } catch (err) {
      if (err instanceof PinPepperConfigError) {
        console.error('[auth-security] Fail-closed PIN configuration error:', err.message);
        return c.json(
          { error: 'Layanan keamanan sementara tidak tersedia. Coba lagi sebentar ya.' },
          503
        );
      }
      throw err;
    }
  } else {
    if (!c.env.APP_ACCESS_PIN) {
      return c.json(
        { error: 'Authentication is not configured on server' },
        500
      );
    }
    isPinValid = verifyAccessPin(parsed.data.pin, c.env.APP_ACCESS_PIN);
  }

  if (!isPinValid) {
    let attemptResult;
    try {
      attemptResult = await recordPinFailureAtomic(supabase, subject, {
        ip: reqMeta.ip,
        userAgent: reqMeta.userAgent,
      });
    } catch (err) {
      console.error(
        '[auth-security] Fail-closed record_pin_failure_atomic error:',
        err instanceof Error ? err.message : 'ERR'
      );
      return c.json(
        { error: 'Layanan keamanan sementara tidak tersedia. Coba lagi sebentar ya.' },
        503
      );
    }

    if (attemptResult.shouldSendAlert) {
      scheduleBackgroundSecurityTask(
        c,
        dispatchPinIntrusionAlert({
          supabase,
          env: c.env,
          userId: subject,
          alertLevel: attemptResult.alertLevel,
          failedAttempts: attemptResult.failedAttempts,
          isHardLocked: attemptResult.isHardLocked,
          retryAfterSeconds: attemptResult.retryAfterSeconds,
          source: 'Login PWA',
          meta: reqMeta,
        })
      );
    }

    if (attemptResult.isHardLocked) {
      console.warn('[auth-security] PIN account hard-locked', {
        lockoutLevel: attemptResult.lockoutLevel,
        failedAttempts: attemptResult.failedAttempts,
      });
      return c.json(
        buildPinHardLockedResponsePayload({
          lockoutLevel: attemptResult.lockoutLevel,
          hardLockedAt: attemptResult.hardLockedAt,
        }),
        423
      );
    }

    if (attemptResult.isLocked && attemptResult.lockedUntil) {
      console.warn('[auth-security] PIN account locked', {
        lockoutLevel: attemptResult.lockoutLevel,
        lockedUntil: attemptResult.lockedUntil,
      });
      c.header('Retry-After', String(attemptResult.retryAfterSeconds));
      return c.json(
        buildPinLockedResponsePayload({
          lockoutLevel: attemptResult.lockoutLevel,
          retryAfterSeconds: attemptResult.retryAfterSeconds,
          lockedUntil: attemptResult.lockedUntil,
          attemptsRemainingBeforeHardLock: attemptResult.attemptsRemainingBeforeHardLock,
        }),
        423
      );
    }

    return c.json(
      buildInvalidPinResponsePayload({
        attemptsUntilNextLockout: attemptResult.attemptsUntilNextLockout,
        attemptsRemainingBeforeHardLock: attemptResult.attemptsRemainingBeforeHardLock,
      }),
      401
    );
  }

  await resetPinLockoutAtomic(supabase, subject);

  if (needsRehash && settings.pinHash && validPepper) {
    await upgradePinHashToPeppered(
      supabase,
      subject,
      parsed.data.pin,
      validPepper,
      settings.pinHash
    );
  }

  const signed = await signAuthToken(
    c.env.APP_AUTH_SECRET,
    subject,
    Date.now(),
    undefined,
    settings.tokenVersion
  );
  return c.json(signed, 200);
});

/**
 * GET /api/v1/auth/webauthn/status (Public)
 */
authRoutes.get('/auth/webauthn/status', async (c) => {
  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const status = await getWebAuthnStatus(supabase, userId);
    return c.json(status, 200);
  } catch (err) {
    return handleWebAuthnError(c, err);
  }
});

/**
 * POST /api/v1/auth/webauthn/register/options (Protected)
 */
authRoutes.post('/auth/webauthn/register/options', requireWebAuth, async (c) => {
  try {
    const supabase = createSupabaseAdmin(c.env);
    const options = await createRegistrationOptions(supabase, c.env, c.req.raw);
    return c.json(options, 200);
  } catch (err) {
    return handleWebAuthnError(c, err);
  }
});

/**
 * POST /api/v1/auth/webauthn/register/verify (Protected)
 */
authRoutes.post('/auth/webauthn/register/verify', requireWebAuth, async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const payload = body as {
    response?: RegistrationResponseJSON;
    deviceName?: string;
    id?: string;
  };
  const responseJson =
    typeof payload?.id === 'string'
      ? (body as RegistrationResponseJSON)
      : payload?.response && typeof payload.response.id === 'string'
        ? payload.response
        : null;
  if (!responseJson?.id || !responseJson?.response?.clientDataJSON) {
    return c.json({ error: 'Payload registrasi WebAuthn tidak lengkap.' }, 400);
  }

  try {
    const supabase = createSupabaseAdmin(c.env);
    const result = await verifyAndSaveRegistration(
      supabase,
      c.env,
      c.req.raw,
      responseJson,
      payload.deviceName
    );
    return c.json(result, 200);
  } catch (err) {
    return handleWebAuthnError(c, err);
  }
});

/**
 * DELETE /api/v1/auth/webauthn/credentials (Protected)
 */
authRoutes.delete('/auth/webauthn/credentials', requireWebAuth, async (c) => {
  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const result = await deleteAllWebAuthnCredentials(supabase, userId);
    return c.json(result, 200);
  } catch (err) {
    return handleWebAuthnError(c, err);
  }
});

/**
 * POST /api/v1/auth/webauthn/login/options (Public)
 */
authRoutes.post('/auth/webauthn/login/options', async (c) => {
  try {
    const supabase = createSupabaseAdmin(c.env);
    const options = await createAuthenticationOptions(supabase, c.env, c.req.raw);
    return c.json(options, 200);
  } catch (err) {
    return handleWebAuthnError(c, err);
  }
});

/**
 * POST /api/v1/auth/webauthn/login/verify (Public)
 */
authRoutes.post('/auth/webauthn/login/verify', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const payload = body as { response?: AuthenticationResponseJSON; id?: string };
  const responseJson =
    typeof payload?.id === 'string'
      ? (body as AuthenticationResponseJSON)
      : payload?.response && typeof payload.response.id === 'string'
        ? payload.response
        : null;
  if (!responseJson?.id || !responseJson?.response?.clientDataJSON) {
    return c.json({ error: 'Payload verifikasi WebAuthn tidak lengkap.' }, 400);
  }

  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const { token, expiresAt, wasHardLocked } = await verifyAuthenticationAndIssueToken(
      supabase,
      c.env,
      c.req.raw,
      responseJson
    );
    if (wasHardLocked) {
      scheduleBackgroundSecurityTask(
        c,
        dispatchHardLockoutRecoveredAlert({
          supabase,
          env: c.env,
          userId,
          recoveryMethod: 'Passkey / Sidik Jari',
          meta: extractRequestSecurityMeta(c.req.raw),
        })
      );
    }
    return c.json({ token, expiresAt }, 200);
  } catch (err) {
    return handleWebAuthnError(c, err);
  }
});

/**
 * POST /api/v1/auth/logout-all (Protected)
 * Step-up verified (PIN or Passkey) atomic token_version bump to revoke every active session.
 */
authRoutes.post('/auth/logout-all', requireWebAuth, async (c) => {
  c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
  c.header('Pragma', 'no-cache');

  const body = await c.req.json().catch(() => null);
  const parsed = LogoutAllSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error:
          parsed.error.issues[0]?.message ??
          'Masukkan PIN atau verifikasi sidik jari untuk melanjutkan.',
        code: 'INVALID_STEP_UP_PAYLOAD',
      },
      400
    );
  }

  const supabase = createSupabaseAdmin(c.env);
  const userId = resolveWebAuthnUserId(c.env);
  const reqMeta = extractRequestSecurityMeta(c.req.raw);

  if (parsed.data.pin) {
    const stepUp = await verifyStepUpPin(supabase, c.env, parsed.data.pin, {
      meta: reqMeta,
      source: 'Autentikasi PIN',
      onBackgroundTask: (task) => scheduleBackgroundSecurityTask(c, task),
    });
    if (!stepUp.ok) {
      if (stepUp.retryAfterSeconds !== undefined) {
        c.header('Retry-After', String(stepUp.retryAfterSeconds));
      }
      return c.json(stepUp.body, stepUp.status);
    }
  } else {
    const rawResp = parsed.data.webauthnResponse as {
      response?: AuthenticationResponseJSON;
      id?: string;
    };
    const responseJson =
      typeof rawResp?.id === 'string'
        ? (rawResp as unknown as AuthenticationResponseJSON)
        : rawResp?.response && typeof rawResp.response.id === 'string'
          ? rawResp.response
          : null;
    if (!responseJson?.id || !responseJson?.response?.clientDataJSON) {
      return c.json(
        {
          error: 'Data verifikasi sidik jari tidak lengkap.',
          code: 'STEP_UP_FAILED',
        },
        400
      );
    }

    try {
      const { wasHardLocked } = await verifyAuthenticationForStepUp(
        supabase,
        c.env,
        c.req.raw,
        responseJson
      );
      if (wasHardLocked) {
        scheduleBackgroundSecurityTask(
          c,
          dispatchHardLockoutRecoveredAlert({
            supabase,
            env: c.env,
            userId,
            recoveryMethod: 'Passkey / Sidik Jari',
            meta: reqMeta,
          })
        );
      }
    } catch (err) {
      if (err instanceof WebAuthnError) {
        return c.json(
          {
            error: err.message,
            code: 'STEP_UP_FAILED',
          },
          err.status
        );
      }
      console.error('[auth-logout-all] Passkey step-up error:', err);
      return c.json(
        { error: 'Ada gangguan sebentar pada verifikasi sidik jari.' },
        500
      );
    }
  }

  try {
    const tokenVersion = await incrementTokenVersionAtomic(supabase, userId);
    return c.json({ ok: true, revokedAll: true, tokenVersion }, 200);
  } catch (err) {
    console.error(
      '[auth-logout-all] Fail-closed token revocation error:',
      err instanceof Error ? err.message : 'ERR'
    );
    return c.json(
      {
        error:
          'Gagal mencabut sesi di server. Coba lagi sebentar ya.',
        code: 'REVOKE_SERVICE_UNAVAILABLE',
      },
      503
    );
  }
});

/**
 * POST /api/v1/auth/pin/reset/request (Public)
 */
authRoutes.post('/auth/pin/reset/request', async (c) => {
  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const result = await requestPinOtp({
      supabase,
      env: c.env,
      userId,
      purpose: 'reset_pin',
    });
    return c.json(result, 200);
  } catch (err) {
    return handlePinOtpError(c, err);
  }
});

/**
 * POST /api/v1/auth/pin/reset/verify (Public)
 */
authRoutes.post('/auth/pin/reset/verify', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = PinOtpVerifySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: parsed.error.issues[0]?.message ?? 'Kode OTP tidak valid.' },
      400
    );
  }

  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const res = await verifyPinOtpStep({
      supabase,
      env: c.env,
      userId,
      purpose: 'reset_pin',
      otp: parsed.data.otp,
    });
    return c.json(res, 200);
  } catch (err) {
    return handlePinOtpError(c, err);
  }
});

/**
 * POST /api/v1/auth/pin/reset/confirm (Public)
 */
authRoutes.post('/auth/pin/reset/confirm', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = PinOtpConfirmSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: parsed.error.issues[0]?.message ?? 'Data reset PIN tidak valid.' },
      400
    );
  }

  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const { wasHardLocked } = await confirmPinWithVerificationToken({
      supabase,
      env: c.env,
      userId,
      purpose: 'reset_pin',
      verificationToken: parsed.data.verificationToken,
      newPin: parsed.data.newPin,
    });
    if (wasHardLocked) {
      scheduleBackgroundSecurityTask(
        c,
        dispatchHardLockoutRecoveredAlert({
          supabase,
          env: c.env,
          userId,
          recoveryMethod: 'Reset PIN via Email OTP',
          meta: extractRequestSecurityMeta(c.req.raw),
        })
      );
    }
    return c.json({ ok: true }, 200);
  } catch (err) {
    return handlePinOtpError(c, err);
  }
});

/**
 * POST /api/v1/auth/pin/change/request (Protected)
 */
authRoutes.post('/auth/pin/change/request', requireWebAuth, async (c) => {
  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const result = await requestPinOtp({
      supabase,
      env: c.env,
      userId,
      purpose: 'change_pin',
    });
    return c.json(result, 200);
  } catch (err) {
    return handlePinOtpError(c, err);
  }
});

/**
 * POST /api/v1/auth/pin/change/verify (Protected)
 */
authRoutes.post('/auth/pin/change/verify', requireWebAuth, async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = PinOtpVerifySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: parsed.error.issues[0]?.message ?? 'Kode OTP tidak valid.' },
      400
    );
  }

  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const res = await verifyPinOtpStep({
      supabase,
      env: c.env,
      userId,
      purpose: 'change_pin',
      otp: parsed.data.otp,
    });
    return c.json(res, 200);
  } catch (err) {
    return handlePinOtpError(c, err);
  }
});

/**
 * POST /api/v1/auth/pin/change/confirm (Protected)
 */
authRoutes.post('/auth/pin/change/confirm', requireWebAuth, async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = PinOtpConfirmSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: parsed.error.issues[0]?.message ?? 'Data ganti PIN tidak valid.' },
      400
    );
  }

  if (!c.env.APP_AUTH_SECRET) {
    return c.json({ error: 'Authentication is not configured on server' }, 500);
  }

  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const { tokenVersion } = await confirmPinWithVerificationToken({
      supabase,
      env: c.env,
      userId,
      purpose: 'change_pin',
      verificationToken: parsed.data.verificationToken,
      newPin: parsed.data.newPin,
    });

    const signed = await signAuthToken(
      c.env.APP_AUTH_SECRET,
      userId,
      Date.now(),
      undefined,
      tokenVersion
    );
    return c.json({ ok: true, ...signed }, 200);
  } catch (err) {
    return handlePinOtpError(c, err);
  }
});

/**
 * GET /api/v1/auth/security/status (Protected)
 * Returns masked recovery email, custom PIN status, and biometric registration status.
 */
authRoutes.get('/auth/security/status', requireWebAuth, async (c) => {
  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const [settings, webauthnStatus] = await Promise.all([
      getSecuritySettings(supabase, userId),
      getWebAuthnStatus(supabase, userId).catch(() => ({ enabled: false, count: 0 })),
    ]);
    const effectiveEmail =
      settings.recoveryEmail || c.env.RECOVERY_EMAIL?.trim().toLowerCase() || null;

    return c.json(
      {
        maskedEmail: effectiveEmail ? maskEmail(effectiveEmail) : null,
        emailConfigured: Boolean(effectiveEmail),
        hasCustomPin: Boolean(settings.pinHash),
        webauthnEnabled: webauthnStatus.enabled,
        webauthnCount: webauthnStatus.count,
      },
      200
    );
  } catch (err) {
    console.error('[security-status] Unexpected error:', err);
    return c.json({ error: 'Ada gangguan sebentar saat memuat status keamanan.' }, 500);
  }
});

/**
 * POST /api/v1/auth/email/change/request-old (Protected)
 */
authRoutes.post('/auth/email/change/request-old', requireWebAuth, async (c) => {
  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const result = await requestPinOtp({
      supabase,
      env: c.env,
      userId,
      purpose: 'change_email_old',
    });
    return c.json(result, 200);
  } catch (err) {
    return handlePinOtpError(c, err);
  }
});

/**
 * POST /api/v1/auth/email/change/verify-old (Protected)
 */
authRoutes.post('/auth/email/change/verify-old', requireWebAuth, async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = PinOtpVerifySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: parsed.error.issues[0]?.message ?? 'Kode verifikasi tidak valid.' },
      400
    );
  }

  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const res = await verifyPinOtpStep({
      supabase,
      env: c.env,
      userId,
      purpose: 'change_email_old',
      otp: parsed.data.otp,
    });
    return c.json(res, 200);
  } catch (err) {
    return handlePinOtpError(c, err);
  }
});

/**
 * POST /api/v1/auth/email/change/request-new (Protected)
 */
authRoutes.post('/auth/email/change/request-new', requireWebAuth, async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = ChangeEmailRequestNewSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: parsed.error.issues[0]?.message ?? 'Data email baru tidak valid.' },
      400
    );
  }

  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const res = await requestChangeEmailNewOtp({
      supabase,
      env: c.env,
      userId,
      verificationToken: parsed.data.verificationToken,
      newEmail: parsed.data.newEmail,
    });
    return c.json(res, 200);
  } catch (err) {
    return handlePinOtpError(c, err);
  }
});

/**
 * POST /api/v1/auth/email/change/confirm-new (Protected)
 */
authRoutes.post('/auth/email/change/confirm-new', requireWebAuth, async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = ChangeEmailConfirmNewSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: parsed.error.issues[0]?.message ?? 'Data konfirmasi email baru tidak valid.' },
      400
    );
  }

  try {
    const supabase = createSupabaseAdmin(c.env);
    const userId = resolveWebAuthnUserId(c.env);
    const res = await confirmChangeEmailNewOtp({
      supabase,
      env: c.env,
      userId,
      verificationToken: parsed.data.verificationToken,
      newEmail: parsed.data.newEmail,
      otp: parsed.data.otp,
    });
    return c.json(res, 200);
  } catch (err) {
    return handlePinOtpError(c, err);
  }
});
