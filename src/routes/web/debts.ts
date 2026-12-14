import { Hono } from 'hono';
import { z } from 'zod';
import {
  InsufficientBalanceError,
  WalletArchivedError,
  toInsufficientBalanceHttpPayload,
} from '../../lib/insufficientBalance';
import {
  ackDebtReminders,
  createDebt,
  deleteDebt,
  getDebtReminders,
  listDebts,
  recordDebtPayment,
  updateDebt,
} from '../../services/debtService';
import {
  computeSha256Hex,
  executeIdempotent,
  validateIdempotencyKeyHeader,
} from '../../services/idempotencyService';
import { getWibDayRange } from '../../utils/wibDate';
import type { Env } from '../../types/env';
import {
  isValidUuid,
  parseJsonBody,
  resolveWebContext,
  scheduleBackgroundTask,
  sendIdempotentResponse,
} from './helpers';

export const webDebtRoutes = new Hono<{ Bindings: Env }>();

const MAX_SAFE_AMOUNT = 1_000_000_000_000;

const StrictCalendarDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Format jatuh tempo harus YYYY-MM-DD.')
  .refine(
    (v) => {
      try {
        getWibDayRange(v);
        return true;
      } catch {
        return false;
      }
    },
    'Tanggal jatuh tempo tidak valid di kalender.'
  );

const CreateDebtSchema = z
  .object({
    direction: z.enum(['payable', 'receivable']),
    counterpartyName: z.string().trim().min(1, 'Nama pihak wajib diisi.').max(120),
    totalAmount: z
      .number({ invalid_type_error: 'Nominal harus berupa angka.' })
      .int('Nominal harus bilangan bulat.')
      .positive('Nominal harus lebih dari 0.')
      .max(MAX_SAFE_AMOUNT, 'Nominal melebihi batas maksimum aman (Rp1 triliun).')
      .refine((v) => Number.isSafeInteger(v), 'Nominal terlalu besar.'),
    dueDate: StrictCalendarDateSchema.nullable().optional(),
    note: z.string().trim().max(300).nullable().optional(),
    affectsWallet: z.boolean().optional().default(false),
    walletId: z.string().uuid('Dompet tidak valid.').nullable().optional(),
  })
  .refine((d) => !d.affectsWallet || Boolean(d.walletId), {
    message: 'Dompet wajib dipilih jika pencatatan ini memengaruhi saldo dompet.',
    path: ['walletId'],
  });

const UpdateDebtSchema = z.object({
  counterpartyName: z.string().trim().min(1).max(120).optional(),
  totalAmount: z
    .number({ invalid_type_error: 'Nominal harus berupa angka.' })
    .int('Nominal harus bilangan bulat.')
    .positive('Nominal harus lebih dari 0.')
    .max(MAX_SAFE_AMOUNT, 'Nominal melebihi batas maksimum aman (Rp1 triliun).')
    .refine((v) => Number.isSafeInteger(v), 'Nominal terlalu besar.')
    .optional(),
  dueDate: StrictCalendarDateSchema.nullable().optional(),
  note: z.string().trim().max(300).nullable().optional(),
  expectedUpdatedAt: z.string().trim().min(1).optional(),
});

const DebtPaymentSchema = z.object({
  walletId: z.string().uuid('Dompet tidak valid.'),
  amount: z
    .number({ invalid_type_error: 'Nominal pembayaran harus berupa angka.' })
    .int('Nominal pembayaran harus bilangan bulat.')
    .positive('Nominal pembayaran harus lebih dari 0.')
    .max(MAX_SAFE_AMOUNT, 'Nominal pembayaran melebihi batas maksimum aman (Rp1 triliun).')
    .refine((v) => Number.isSafeInteger(v), 'Nominal pembayaran terlalu besar.'),
  note: z.string().trim().max(300).nullable().optional(),
});

/**
 * GET /api/v1/web/debts?direction=all|payable|receivable&status=active|paid|all
 */
webDebtRoutes.get('/debts', async (c) => {
  const direction = c.req.query('direction')?.trim() || 'all';
  const status = c.req.query('status')?.trim() || 'active';

  if (!['all', 'payable', 'receivable'].includes(direction)) {
    return c.json({ error: 'Filter direction tidak valid.' }, 400);
  }
  if (!['active', 'paid', 'all'].includes(status)) {
    return c.json({ error: 'Filter status tidak valid.' }, 400);
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const res = await listDebts(supabase, user.id, {
    direction: direction as 'all' | 'payable' | 'receivable',
    status: status as 'active' | 'paid' | 'all',
  });
  return c.json(res, 200);
});

/**
 * POST /api/v1/web/debts
 */
webDebtRoutes.post('/debts', async (c) => {
  const idempCheck = validateIdempotencyKeyHeader(c.req.header('Idempotency-Key'));
  if (!idempCheck.valid) {
    return c.json({ error: idempCheck.error }, 400);
  }

  const parsed = await parseJsonBody(c, CreateDebtSchema, 'Data utang/piutang tidak valid.');
  if (!parsed.ok) return parsed.response;

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const requestHash = idempCheck.key
    ? await computeSha256Hex(JSON.stringify(parsed.data))
    : '';

  const idemRes = await executeIdempotent({
    supabase,
    userId: user.id,
    key: idempCheck.key,
    endpoint: 'POST /api/v1/web/debts',
    requestHash,
    scheduleBackground: (task) => scheduleBackgroundTask(c, task),
    execute: async () => {
      try {
        const res = await createDebt(supabase, user.id, {
          ...parsed.data,
          ...(idempCheck.key ? { idempotencyKey: idempCheck.key } : {}),
        });
        return { status: 201, body: res };
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return { status: 422, body: toInsufficientBalanceHttpPayload(err) };
        }
        if (err instanceof WalletArchivedError) {
          return { status: 400, body: { error: err.message } };
        }
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'WALLET_REQUIRED') {
          return {
            status: 400,
            body: {
              error: 'Dompet wajib dipilih jika pencatatan ini memengaruhi saldo dompet.',
            },
          };
        }
        if (msg === 'WALLET_NOT_FOUND') {
          return { status: 400, body: { error: 'Dompet tidak ditemukan.' } };
        }
        if (msg === 'INVALID_AMOUNT' || msg === 'INVALID_DIRECTION' || msg === 'INVALID_COUNTERPARTY') {
          return { status: 400, body: { error: 'Data utang/piutang tidak valid.' } };
        }
        throw err;
      }
    },
  });

  return sendIdempotentResponse(c, idemRes);
});

/**
 * POST /api/v1/web/debts/:id/payments
 */
webDebtRoutes.post('/debts/:id/payments', async (c) => {
  const idempCheck = validateIdempotencyKeyHeader(c.req.header('Idempotency-Key'));
  if (!idempCheck.valid) {
    return c.json({ error: idempCheck.error }, 400);
  }

  const debtId = c.req.param('id');
  if (!isValidUuid(debtId)) {
    return c.json({ error: 'ID utang/piutang tidak valid.' }, 400);
  }

  const parsed = await parseJsonBody(c, DebtPaymentSchema, 'Data pembayaran tidak valid.');
  if (!parsed.ok) return parsed.response;

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const requestHash = idempCheck.key
    ? await computeSha256Hex(JSON.stringify({ debtId, ...parsed.data }))
    : '';

  const idemRes = await executeIdempotent({
    supabase,
    userId: user.id,
    key: idempCheck.key,
    endpoint: `POST /api/v1/web/debts/${debtId}/payments`,
    requestHash,
    scheduleBackground: (task) => scheduleBackgroundTask(c, task),
    execute: async () => {
      try {
        const res = await recordDebtPayment(supabase, user.id, {
          debtId,
          walletId: parsed.data.walletId,
          amount: parsed.data.amount,
          note: parsed.data.note ?? null,
          idempotencyKey: idempCheck.key,
        });
        return { status: 200, body: res };
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return { status: 422, body: toInsufficientBalanceHttpPayload(err) };
        }
        if (err instanceof WalletArchivedError) {
          return { status: 400, body: { error: err.message } };
        }
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'DEBT_ALREADY_PAID') {
          return { status: 400, body: { error: 'Utang/piutang ini sudah lunas.' } };
        }
        if (msg === 'PAYMENT_EXCEEDS_REMAINING') {
          return { status: 400, body: { error: 'Nominal pembayaran melebihi sisa tagihan.' } };
        }
        if (msg === 'WALLET_NOT_FOUND') {
          return { status: 400, body: { error: 'Dompet tidak ditemukan.' } };
        }
        if (msg === 'DEBT_NOT_FOUND') {
          return { status: 404, body: { error: 'Utang/piutang tidak ditemukan.' } };
        }
        if (msg === 'INVALID_AMOUNT') {
          return { status: 400, body: { error: 'Nominal pembayaran harus lebih dari 0.' } };
        }
        throw err;
      }
    },
  });

  return sendIdempotentResponse(c, idemRes);
});

/**
 * PATCH /api/v1/web/debts/:id
 */
webDebtRoutes.patch('/debts/:id', async (c) => {
  const debtId = c.req.param('id');
  if (!isValidUuid(debtId)) {
    return c.json({ error: 'ID utang/piutang tidak valid.' }, 400);
  }

  const parsed = await parseJsonBody(c, UpdateDebtSchema, 'Data pembaruan tidak valid.');
  if (!parsed.ok) return parsed.response;

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  try {
    const res = await updateDebt(supabase, user.id, debtId, parsed.data);
    return c.json(res, 200);
  } catch (err) {
    if (err instanceof InsufficientBalanceError) {
      return c.json(toInsufficientBalanceHttpPayload(err), 422);
    }
    if (err instanceof WalletArchivedError) {
      return c.json({ error: err.message }, 400);
    }
    const msg = err instanceof Error ? err.message : '';
    if (msg === 'CONFLICT_STALE_DATA') {
      return c.json(
        {
          error:
            'Catatan utang/piutang ini baru saja diubah dari perangkat lain. Muat ulang lalu coba lagi ya.',
          code: 'CONFLICT_STALE_DATA',
        },
        409
      );
    }
    if (msg === 'TOTAL_BELOW_PAID') {
      return c.json(
        { error: 'Total nominal tidak boleh lebih kecil dari jumlah yang sudah dibayar.' },
        400
      );
    }
    if (msg === 'DEBT_NOT_FOUND') {
      return c.json({ error: 'Utang/piutang tidak ditemukan.' }, 404);
    }
    throw err;
  }
});

/**
 * DELETE /api/v1/web/debts/:id
 */
webDebtRoutes.delete('/debts/:id', async (c) => {
  const debtId = c.req.param('id');
  if (!isValidUuid(debtId)) {
    return c.json({ error: 'ID utang/piutang tidak valid.' }, 400);
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  try {
    const res = await deleteDebt(supabase, user.id, debtId);
    if (!res.deleted) {
      return c.json({ error: 'Utang/piutang tidak ditemukan.' }, 404);
    }
    return c.json(
      { deletedId: res.deletedId ?? debtId, updatedWallet: res.updatedWallet },
      200
    );
  } catch (err) {
    if (err instanceof InsufficientBalanceError) {
      return c.json(toInsufficientBalanceHttpPayload(err), 422);
    }
    if (err instanceof WalletArchivedError) {
      return c.json({ error: err.message }, 400);
    }
    const msg = err instanceof Error ? err.message : '';
    if (msg === 'DEBT_HAS_PAYMENTS') {
      return c.json(
        {
          error:
            'Utang/piutang yang sudah memiliki riwayat pembayaran tidak dapat dihapus agar saldo dompet tetap akurat.',
        },
        409
      );
    }
    if (msg === 'TALANGAN_DELETE_UNSUPPORTED') {
      return c.json(
        {
          error:
            'Piutang dari split bill atau talangan tidak dapat dihapus langsung agar kekayaan bersih dan saldo dompet tetap akurat. Tandai lunas saat dana sudah kembali.',
        },
        409
      );
    }
    throw err;
  }
});

/**
 * GET /api/v1/web/reminders/debts
 */
webDebtRoutes.get('/reminders/debts', async (c) => {
  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const reminders = await getDebtReminders(supabase, user.id);
  return c.json(reminders, 200);
});

/**
 * POST /api/v1/web/reminders/debts/ack
 */
webDebtRoutes.post('/reminders/debts/ack', async (c) => {
  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const res = await ackDebtReminders(supabase, user.id);
  return c.json(res, 200);
});
