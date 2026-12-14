import { Hono } from 'hono';
import { z } from 'zod';
import {
  InsufficientBalanceError,
  NegativeTargetBalanceError,
  WalletArchivedError,
  toInsufficientBalanceHttpPayload,
} from '../../lib/insufficientBalance';
import { validateIdempotencyKeyHeader } from '../../services/idempotencyService';
import {
  executeAccountReconciliation,
  getLedgerHealthAndAuditQueue,
  getReconciliationHistory,
  getReconciliationOverview,
  repairAccountBalanceCache,
} from '../../services/reconciliationService';
import type { Env } from '../../types/env';
import { resolveWebContext } from './helpers';

export const webReconciliationRoutes = new Hono<{ Bindings: Env }>();

const MAX_SAFE_AMOUNT = 1_000_000_000_000;

const ReconcilePostSchema = z.object({
  accountId: z.string().uuid('accountId harus berupa UUID yang valid.'),
  actualBalance: z
    .number()
    .int('actualBalance harus berupa bilangan bulat.')
    .finite('actualBalance harus berupa angka valid.')
    .min(0, 'Saldo aktual tidak boleh negatif (minimal Rp0).')
    .max(MAX_SAFE_AMOUNT, 'Saldo aktual melebihi batas maksimum aman (Rp1 triliun).'),
  resolutionType: z.enum(['matched', 'adjustment', 'recorded_mutation']),
  categoryId: z.string().uuid().nullable().optional(),
  note: z.string().max(240).nullable().optional(),
  idempotencyKey: z.string().min(4).max(128).nullable().optional(),
  expectedRecordedBalance: z
    .number()
    .int('expectedRecordedBalance harus berupa bilangan bulat.')
    .min(0)
    .max(MAX_SAFE_AMOUNT)
    .nullable()
    .optional(),
});

const RepairCachePostSchema = z.object({
  accountId: z.string().uuid('accountId harus berupa UUID yang valid.'),
});

/**
 * GET /api/v1/web/reconciliations/overview
 */
webReconciliationRoutes.get('/reconciliations/overview', async (c) => {
  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  try {
    const overview = await getReconciliationOverview(supabase, user.id);
    return c.json(overview, 200);
  } catch (err) {
    console.error('[reconciliations] GET /overview failed:', err);
    return c.json(
      { error: 'Gagal memuat ringkasan rekonsiliasi saldo. Silakan coba lagi.' },
      500
    );
  }
});

/**
 * POST /api/v1/web/reconciliations
 */
webReconciliationRoutes.post('/reconciliations', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Payload JSON tidak valid.' }, 400);
  }

  const parsed = ReconcilePostSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: parsed.error.issues[0]?.message ?? 'Input rekonsiliasi tidak valid.',
      },
      400
    );
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const headerCheck = validateIdempotencyKeyHeader(c.req.header('Idempotency-Key'));
  if (!headerCheck.valid) {
    return c.json({ error: headerCheck.error, code: 'INVALID_IDEMPOTENCY_KEY' }, 400);
  }
  const headerIdempKey = headerCheck.key;

  try {
    const result = await executeAccountReconciliation(supabase, user.id, {
      ...parsed.data,
      idempotencyKey: parsed.data.idempotencyKey || headerIdempKey,
    });
    return c.json(result, 200);
  } catch (err) {
    if (err instanceof InsufficientBalanceError) {
      return c.json(toInsufficientBalanceHttpPayload(err), 422);
    }
    if (err instanceof NegativeTargetBalanceError || err instanceof WalletArchivedError) {
      return c.json({ error: err.message, code: err.code }, 400);
    }
    const msg = err instanceof Error ? err.message : '';
    if (msg === 'WALLET_NOT_FOUND') {
      return c.json({ error: 'Dompet tidak ditemukan atau sudah diarsipkan.' }, 404);
    }
    if (/STALE_WALLET_BALANCE/i.test(msg)) {
      return c.json(
        {
          error:
            'Saldo dompet baru saja berubah sejak halaman dimuat. Muat ulang saldo terbaru lalu cocokkan lagi ya.',
          code: 'STALE_WALLET_BALANCE',
        },
        409
      );
    }
    if (/IDEMPOTENCY_KEY_CONFLICT/i.test(msg)) {
      return c.json(
        { error: 'Kunci permintaan sudah dipakai untuk rekonsiliasi berbeda.', code: 'IDEMPOTENCY_KEY_CONFLICT' },
        409
      );
    }
    if (
      msg === 'ACCOUNT_ID_REQUIRED' ||
      msg === 'INVALID_ACTUAL_BALANCE' ||
      msg === 'INVALID_RESOLUTION_TYPE' ||
      /^Nominal saldo/i.test(msg)
    ) {
      return c.json({ error: /^Nominal saldo/i.test(msg) ? msg : 'Input rekonsiliasi tidak valid.' }, 400);
    }
    console.error('[reconciliations] POST /reconciliations failed:', err);
    return c.json(
      { error: 'Gagal menyimpan rekonsiliasi saldo. Silakan coba lagi.' },
      500
    );
  }
});

/**
 * GET /api/v1/web/reconciliations/history?accountId=&limit=20
 */
webReconciliationRoutes.get('/reconciliations/history', async (c) => {
  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const accountId = c.req.query('accountId')?.trim() || undefined;
  const rawLimit = c.req.query('limit');
  const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 20;
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(1, parsedLimit), 50)
    : 20;

  try {
    const items = await getReconciliationHistory(supabase, user.id, {
      accountId,
      limit,
    });
    return c.json({ items }, 200);
  } catch (err) {
    console.error('[reconciliations] GET /history failed:', err);
    return c.json(
      { error: 'Gagal memuat riwayat rekonsiliasi. Silakan coba lagi.' },
      500
    );
  }
});

/**
 * GET /api/v1/web/audit/ledger-health
 */
webReconciliationRoutes.get('/audit/ledger-health', async (c) => {
  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  try {
    const health = await getLedgerHealthAndAuditQueue(supabase, user.id);
    return c.json(health, 200);
  } catch (err) {
    console.error('[reconciliations] GET /audit/ledger-health failed:', err);
    return c.json(
      { error: 'Gagal memeriksa kesehatan ledger. Silakan coba lagi.' },
      500
    );
  }
});

/**
 * POST /api/v1/web/audit/ledger-health/repair
 */
webReconciliationRoutes.post('/audit/ledger-health/repair', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Payload JSON tidak valid.' }, 400);
  }

  const parsed = RepairCachePostSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: parsed.error.issues[0]?.message ?? 'accountId tidak valid.',
      },
      400
    );
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  try {
    const repaired = await repairAccountBalanceCache(
      supabase,
      user.id,
      parsed.data.accountId
    );
    return c.json(repaired, 200);
  } catch (err) {
    if (err instanceof InsufficientBalanceError) {
      return c.json(toInsufficientBalanceHttpPayload(err), 422);
    }
    if (err instanceof NegativeTargetBalanceError || err instanceof WalletArchivedError) {
      return c.json({ error: err.message, code: err.code }, 400);
    }
    const msg = err instanceof Error ? err.message : '';
    if (msg === 'WALLET_NOT_FOUND') {
      return c.json({ error: 'Dompet tidak ditemukan.' }, 404);
    }
    console.error('[reconciliations] POST /audit/ledger-health/repair failed:', err);
    return c.json(
      { error: 'Gagal memperbaiki cache saldo. Silakan coba lagi.' },
      500
    );
  }
});
