import { Hono } from 'hono';
import { z } from 'zod';
import {
  InsufficientBalanceError,
  WalletArchivedError,
  toInsufficientBalanceHttpPayload,
} from '../../lib/insufficientBalance';
import {
  MAX_INTERVAL_MONTHS,
  MAX_RECURRING_BILL_AMOUNT,
  RecurringBillServiceError,
  createRecurringBill,
  deleteRecurringBill,
  listRecurringBills,
  payRecurringBill,
  updateRecurringBill,
} from '../../services/recurringBillService';
import {
  computeSha256Hex,
  executeIdempotent,
  validateIdempotencyKeyHeader,
} from '../../services/idempotencyService';
import type { Env } from '../../types/env';
import {
  isValidUuid,
  parseJsonBody,
  resolveWebContext,
  scheduleBackgroundTask,
  sendIdempotentResponse,
} from './helpers';

export const webRecurringBillRoutes = new Hono<{ Bindings: Env }>();

const YmdSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Format tanggal wajib YYYY-MM-DD.');

const ReminderDaysSchema = z
  .array(z.number().int().min(0).max(60))
  .min(1, 'Minimal 1 jadwal pengingat.')
  .max(10, 'Maksimal 10 jadwal pengingat.');

const CreateRecurringBillSchema = z.object({
  name: z.string().trim().min(1, 'Nama tagihan wajib diisi.').max(120),
  amount: z
    .number()
    .int('Nominal tagihan harus bilangan bulat.')
    .finite('Nominal harus berupa angka.')
    .positive('Nominal tagihan harus lebih dari Rp0.')
    .max(MAX_RECURRING_BILL_AMOUNT),
  categoryId: z.string().uuid().nullable().optional(),
  defaultWalletId: z.string().uuid().nullable().optional(),
  intervalMonths: z.number().int().min(1).max(MAX_INTERVAL_MONTHS).default(1),
  dueDay: z.number().int().min(1).max(31).optional(),
  nextDueDate: YmdSchema,
  reminderDaysBefore: ReminderDaysSchema.optional(),
  isActive: z.boolean().optional(),
  notes: z.string().max(500).nullable().optional(),
});

const UpdateRecurringBillSchema = z
  .object({
    name: z.string().trim().min(1, 'Nama tagihan tidak boleh kosong.').max(120).optional(),
    amount: z
      .number()
      .int('Nominal tagihan harus bilangan bulat.')
      .finite()
      .positive('Nominal tagihan harus lebih dari Rp0.')
      .max(MAX_RECURRING_BILL_AMOUNT)
      .optional(),
    categoryId: z.string().uuid().nullable().optional(),
    defaultWalletId: z.string().uuid().nullable().optional(),
    intervalMonths: z.number().int().min(1).max(MAX_INTERVAL_MONTHS).optional(),
    dueDay: z.number().int().min(1).max(31).optional(),
    nextDueDate: YmdSchema.optional(),
    reminderDaysBefore: ReminderDaysSchema.optional(),
    isActive: z.boolean().optional(),
    notes: z.string().max(500).nullable().optional(),
    expectedUpdatedAt: z.string().trim().min(1).optional(),
  })
  .refine(
    (data) =>
      Object.keys(data).some((k) => k !== 'expectedUpdatedAt' && data[k as keyof typeof data] !== undefined),
    {
      message: 'Minimal satu field harus diisi untuk diperbarui.',
    }
  );

const PayRecurringBillSchema = z.object({
  walletId: z.string().uuid('Dompet pembayaran wajib dipilih.'),
  actualAmount: z
    .number()
    .int('Nominal bayar aktual harus bilangan bulat.')
    .finite()
    .positive('Nominal bayar aktual harus lebih dari Rp0.')
    .max(MAX_RECURRING_BILL_AMOUNT)
    .nullable()
    .optional(),
  paidDate: YmdSchema.nullable().optional(),
  expectedCycleDueDate: YmdSchema.nullable().optional(),
});

function handleBillError(c: Parameters<typeof resolveWebContext>[0], err: unknown) {
  if (err instanceof InsufficientBalanceError) {
    return c.json(toInsufficientBalanceHttpPayload(err), 422);
  }
  if (err instanceof WalletArchivedError) {
    return c.json({ ok: false, code: err.code, error: err.message }, 400);
  }
  if (err instanceof RecurringBillServiceError) {
    return c.json({ ok: false, code: err.code, error: err.message }, err.status);
  }
  console.error('[web/recurring-bills] Unexpected error:', err);
  return c.json(
    { ok: false, error: 'Terjadi kendala sementara pada layanan tagihan rutin.' },
    500
  );
}

webRecurringBillRoutes.get('/recurring-bills', async (c) => {
  const ctxRes = await resolveWebContext(c);
  if (!ctxRes.ok) return ctxRes.response;

  const activeOnly = c.req.query('activeOnly') === 'true';
  try {
    const result = await listRecurringBills(ctxRes.ctx.supabase, ctxRes.ctx.user.id, {
      activeOnly,
    });
    return c.json(result, 200);
  } catch (err) {
    return handleBillError(c, err);
  }
});

webRecurringBillRoutes.post('/recurring-bills', async (c) => {
  const idempCheck = validateIdempotencyKeyHeader(c.req.header('Idempotency-Key'));
  if (!idempCheck.valid) {
    return c.json({ ok: false, error: idempCheck.error }, 400);
  }

  const ctxRes = await resolveWebContext(c);
  if (!ctxRes.ok) return ctxRes.response;

  const parsed = await parseJsonBody(
    c,
    CreateRecurringBillSchema,
    'Data tagihan rutin tidak valid.'
  );
  if (!parsed.ok) return parsed.response;

  const requestHash = idempCheck.key
    ? await computeSha256Hex(JSON.stringify(parsed.data))
    : '';

  const idemRes = await executeIdempotent({
    supabase: ctxRes.ctx.supabase,
    userId: ctxRes.ctx.user.id,
    key: idempCheck.key,
    endpoint: 'POST /api/v1/web/recurring-bills',
    requestHash,
    scheduleBackground: (task) => scheduleBackgroundTask(c, task),
    execute: async () => {
      try {
        const bill = await createRecurringBill(
          ctxRes.ctx.supabase,
          ctxRes.ctx.user.id,
          parsed.data
        );
        return { status: 201, body: { ok: true, bill } };
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return { status: 422, body: toInsufficientBalanceHttpPayload(err) };
        }
        if (err instanceof WalletArchivedError) {
          return { status: 400, body: { ok: false, code: err.code, error: err.message } };
        }
        if (err instanceof RecurringBillServiceError) {
          return { status: err.status, body: { ok: false, code: err.code, error: err.message } };
        }
        throw err;
      }
    },
  });

  return sendIdempotentResponse(c, idemRes);
});

webRecurringBillRoutes.patch('/recurring-bills/:id', async (c) => {
  const billId = c.req.param('id');
  if (!isValidUuid(billId)) {
    return c.json({ error: 'ID tagihan tidak valid.' }, 400);
  }

  const ctxRes = await resolveWebContext(c);
  if (!ctxRes.ok) return ctxRes.response;

  const parsed = await parseJsonBody(
    c,
    UpdateRecurringBillSchema,
    'Data perubahan tagihan tidak valid.'
  );
  if (!parsed.ok) return parsed.response;

  try {
    const bill = await updateRecurringBill(
      ctxRes.ctx.supabase,
      ctxRes.ctx.user.id,
      billId,
      parsed.data
    );
    return c.json({ ok: true, bill }, 200);
  } catch (err) {
    return handleBillError(c, err);
  }
});

webRecurringBillRoutes.delete('/recurring-bills/:id', async (c) => {
  const billId = c.req.param('id');
  if (!isValidUuid(billId)) {
    return c.json({ error: 'ID tagihan tidak valid.' }, 400);
  }

  const ctxRes = await resolveWebContext(c);
  if (!ctxRes.ok) return ctxRes.response;

  try {
    const result = await deleteRecurringBill(
      ctxRes.ctx.supabase,
      ctxRes.ctx.user.id,
      billId
    );
    return c.json({ ok: true, ...result }, 200);
  } catch (err) {
    return handleBillError(c, err);
  }
});

webRecurringBillRoutes.post('/recurring-bills/:id/pay', async (c) => {
  const billId = c.req.param('id');
  if (!isValidUuid(billId)) {
    return c.json({ error: 'ID tagihan tidak valid.' }, 400);
  }

  const idempCheck = validateIdempotencyKeyHeader(c.req.header('Idempotency-Key'));
  if (!idempCheck.valid) {
    return c.json({ ok: false, error: idempCheck.error }, 400);
  }

  const ctxRes = await resolveWebContext(c);
  if (!ctxRes.ok) return ctxRes.response;

  const parsed = await parseJsonBody(
    c,
    PayRecurringBillSchema,
    'Data pembayaran tagihan tidak valid.'
  );
  if (!parsed.ok) return parsed.response;

  const requestHash = idempCheck.key
    ? await computeSha256Hex(JSON.stringify({ billId, ...parsed.data }))
    : '';

  const idemRes = await executeIdempotent({
    supabase: ctxRes.ctx.supabase,
    userId: ctxRes.ctx.user.id,
    key: idempCheck.key,
    endpoint: `POST /api/v1/web/recurring-bills/${billId}/pay`,
    requestHash,
    scheduleBackground: (task) => scheduleBackgroundTask(c, task),
    execute: async () => {
      try {
        const payment = await payRecurringBill(ctxRes.ctx.supabase, ctxRes.ctx.user.id, {
          billId,
          walletId: parsed.data.walletId,
          actualAmount: parsed.data.actualAmount ?? null,
          paidDate: parsed.data.paidDate ?? null,
          expectedCycleDueDate: parsed.data.expectedCycleDueDate ?? null,
          source: 'web',
          externalMessageId: idempCheck.key ? `web_bill_${idempCheck.key}` : null,
        });
        return { status: 200, body: { ok: true, payment } };
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return { status: 422, body: toInsufficientBalanceHttpPayload(err) };
        }
        if (err instanceof WalletArchivedError) {
          return { status: 400, body: { ok: false, code: err.code, error: err.message } };
        }
        if (err instanceof RecurringBillServiceError) {
          return { status: err.status, body: { ok: false, code: err.code, error: err.message } };
        }
        throw err;
      }
    },
  });

  return sendIdempotentResponse(c, idemRes);
});
