import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  BackupServiceError,
  exportUserBackupSnapshot,
  MAX_BACKUP_PAYLOAD_BYTES,
  restoreUserBackupAtomic,
  validateBackupSnapshotPreview,
  verifyStepUpPin,
} from '../../services/backupService';
import {
  computeSha256Hex,
  executeIdempotent,
  validateIdempotencyKeyHeader,
} from '../../services/idempotencyService';
import {
  extractRequestSecurityMeta,
  scheduleBackgroundSecurityTask,
} from '../../services/securityAlertService';
import type { Env } from '../../types/env';
import {
  resolveWebContext,
  scheduleBackgroundTask,
  sendIdempotentResponse,
} from './helpers';

export const webBackupRoutes = new Hono<{ Bindings: Env }>();

const PinSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'PIN harus tepat 6 digit angka.');

const ExportBackupBodySchema = z.object({
  pin: PinSchema,
});

const ValidateBackupBodySchema = z.object({
  snapshot: z.unknown(),
});

const RestoreBackupBodySchema = z.object({
  pin: PinSchema,
  confirmationText: z.string().trim().min(1, 'Ketik PULIHKAN untuk mengonfirmasi pemulihan data.'),
  snapshot: z.unknown(),
});

const textEncoder = new TextEncoder();

function applyNoStoreHeaders(c: Context<{ Bindings: Env }>): void {
  c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
  c.header('Pragma', 'no-cache');
}

/**
 * Reads and parses JSON body while strictly enforcing the 5 MB payload ceiling
 * (checks both Content-Length header and actual decoded byte length).
 */
async function readBoundedJsonBody(
  c: Context<{ Bindings: Env }>
): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
  const contentLengthHeader = c.req.header('content-length');
  if (contentLengthHeader) {
    const declaredLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BACKUP_PAYLOAD_BYTES) {
      return {
        ok: false,
        response: c.json(
          {
            error: 'Ukuran payload backup melebihi batas maksimal 5 MB.',
            code: 'PAYLOAD_TOO_LARGE',
          },
          413
        ),
      };
    }
  }

  let rawText: string;
  try {
    rawText = await c.req.text();
  } catch {
    return {
      ok: false,
      response: c.json({ error: 'Body request tidak dapat dibaca.' }, 400),
    };
  }

  if (textEncoder.encode(rawText).byteLength > MAX_BACKUP_PAYLOAD_BYTES) {
    return {
      ok: false,
      response: c.json(
        {
          error: 'Ukuran payload backup melebihi batas maksimal 5 MB.',
          code: 'PAYLOAD_TOO_LARGE',
        },
        413
      ),
    };
  }

  try {
    return { ok: true, body: JSON.parse(rawText) };
  } catch {
    return {
      ok: false,
      response: c.json({ error: 'Format JSON request tidak valid.' }, 400),
    };
  }
}

/**
 * POST /api/v1/web/backup/export
 * Step-Up PIN verified snapshot export. Plaintext is returned over HTTPS for local
 * zero-knowledge encryption on the client device; never cached or logged.
 */
webBackupRoutes.post('/backup/export', async (c) => {
  applyNoStoreHeaders(c);

  const bounded = await readBoundedJsonBody(c);
  if (!bounded.ok) return bounded.response;

  const parsed = ExportBackupBodySchema.safeParse(bounded.body);
  if (!parsed.success) {
    return c.json(
      { error: parsed.error.issues[0]?.message ?? 'PIN harus tepat 6 digit angka.' },
      400
    );
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const stepUp = await verifyStepUpPin(supabase, c.env, parsed.data.pin, {
    meta: extractRequestSecurityMeta(c.req.raw),
    onBackgroundTask: (task) => scheduleBackgroundSecurityTask(c, task),
  });
  if (!stepUp.ok) {
    if (stepUp.retryAfterSeconds !== undefined) {
      c.header('Retry-After', String(stepUp.retryAfterSeconds));
    }
    return c.json(stepUp.body, stepUp.status);
  }

  try {
    const snapshot = await exportUserBackupSnapshot(supabase, user.id);
    return c.json({ snapshot }, 200);
  } catch (err) {
    if (err instanceof BackupServiceError) {
      return c.json({ error: err.message, code: err.code }, err.status);
    }
    return c.json(
      {
        error: 'Gagal membuat snapshot backup. Coba lagi sebentar ya.',
        code: 'BACKUP_EXPORT_FAILED',
      },
      500
    );
  }
});

/**
 * POST /api/v1/web/backup/validate
 * Read-only dry-run validation & diff preview of a client-decrypted backup snapshot.
 */
webBackupRoutes.post('/backup/validate', async (c) => {
  applyNoStoreHeaders(c);

  const bounded = await readBoundedJsonBody(c);
  if (!bounded.ok) return bounded.response;

  const parsed = ValidateBackupBodySchema.safeParse(bounded.body);
  if (!parsed.success || parsed.data.snapshot === undefined) {
    return c.json({ error: 'Data snapshot backup wajib disertakan.' }, 400);
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  try {
    const preview = await validateBackupSnapshotPreview(
      supabase,
      user.id,
      parsed.data.snapshot
    );
    return c.json(preview, 200);
  } catch (err) {
    if (err instanceof BackupServiceError) {
      return c.json({ valid: false, error: err.message, code: err.code }, err.status);
    }
    return c.json(
      {
        valid: false,
        error: 'Gagal memvalidasi snapshot backup.',
        code: 'BACKUP_VALIDATE_FAILED',
      },
      500
    );
  }
});

/**
 * POST /api/v1/web/backup/restore
 * Step-Up PIN + "PULIHKAN" double-confirmation atomic restore.
 */
webBackupRoutes.post('/backup/restore', async (c) => {
  applyNoStoreHeaders(c);

  const bounded = await readBoundedJsonBody(c);
  if (!bounded.ok) return bounded.response;

  const parsed = RestoreBackupBodySchema.safeParse(bounded.body);
  if (!parsed.success) {
    return c.json(
      {
        error:
          parsed.error.issues[0]?.message ??
          'PIN, konfirmasi PULIHKAN, dan data snapshot wajib diisi.',
      },
      400
    );
  }

  if (parsed.data.confirmationText.trim().toUpperCase() !== 'PULIHKAN') {
    return c.json(
      {
        error: 'Ketik kata PULIHKAN dengan tepat untuk melanjutkan pemulihan data.',
        code: 'INVALID_CONFIRMATION_TEXT',
      },
      400
    );
  }

  const idempCheck = validateIdempotencyKeyHeader(c.req.header('Idempotency-Key'));
  if (!idempCheck.valid) {
    return c.json({ error: idempCheck.error, code: 'INVALID_IDEMPOTENCY_KEY' }, 400);
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const stepUp = await verifyStepUpPin(supabase, c.env, parsed.data.pin, {
    meta: extractRequestSecurityMeta(c.req.raw),
    onBackgroundTask: (task) => scheduleBackgroundSecurityTask(c, task),
  });
  if (!stepUp.ok) {
    if (stepUp.retryAfterSeconds !== undefined) {
      c.header('Retry-After', String(stepUp.retryAfterSeconds));
    }
    return c.json(stepUp.body, stepUp.status);
  }

  const requestHash = idempCheck.key
    ? await computeSha256Hex(
        JSON.stringify({
          confirmationText: parsed.data.confirmationText.trim().toUpperCase(),
          snapshot: parsed.data.snapshot,
        })
      )
    : '';

  const idemRes = await executeIdempotent({
    supabase,
    userId: user.id,
    key: idempCheck.key,
    endpoint: 'POST /api/v1/web/backup/restore',
    requestHash,
    staleSeconds: 120,
    scheduleBackground: (task) => scheduleBackgroundTask(c, task),
    execute: async () => {
      try {
        const result = await restoreUserBackupAtomic(
          supabase,
          user.id,
          parsed.data.snapshot
        );
        return {
          status: 200,
          body: {
            restored: true,
            restoredAt: result.restoredAt,
            restoredCounts: result.restoredCounts,
          },
        };
      } catch (err) {
        if (err instanceof BackupServiceError) {
          return { status: err.status, body: { error: err.message, code: err.code } };
        }
        return {
          status: 500,
          body: {
            error: 'Terjadi gangguan saat memulihkan data. Data saat ini tetap aman.',
            code: 'BACKUP_RESTORE_FAILED',
          },
        };
      }
    },
  });

  return sendIdempotentResponse(c, idemRes);
});
