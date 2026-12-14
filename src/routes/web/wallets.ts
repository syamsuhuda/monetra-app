import { Hono } from 'hono';
import { z } from 'zod';
import {
  computeSha256Hex,
  executeIdempotent,
  validateIdempotencyKeyHeader,
} from '../../services/idempotencyService';
import {
  WalletService,
  WalletServiceError,
} from '../../services/transactions/walletService';
import type { Env } from '../../types/env';
import {
  isValidUuid,
  parseJsonBody,
  resolveWebContext,
  scheduleBackgroundTask,
  sendIdempotentResponse,
} from './helpers';

export const webWalletRoutes = new Hono<{ Bindings: Env }>();

const MAX_SAFE_AMOUNT = 1_000_000_000_000;

const CreateWalletSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Nama dompet tidak boleh kosong.')
    .max(50, 'Nama dompet maksimal 50 karakter.'),
  initialBalance: z
    .number({ invalid_type_error: 'Saldo awal harus berupa angka.' })
    .int('Saldo awal harus bilangan bulat.')
    .min(0, 'Saldo awal tidak boleh negatif.')
    .max(MAX_SAFE_AMOUNT, 'Saldo awal melebihi batas maksimum aman (Rp1 triliun).')
    .optional()
    .default(0),
  type: z.enum(['cash', 'bank', 'ewallet', 'investment']).optional().default('bank'),
  isEmergencyFund: z.boolean().optional(),
});

const UpdateWalletSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Nama dompet tidak boleh kosong.')
      .max(50, 'Nama dompet maksimal 50 karakter.')
      .optional(),
    isArchived: z.boolean().optional(),
    isEmergencyFund: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.name !== undefined ||
      v.isArchived !== undefined ||
      v.isEmergencyFund !== undefined,
    {
      message:
        'Minimal satu perubahan (name, isArchived, atau isEmergencyFund) wajib diisi.',
    }
  );

function handleWalletServiceError(
  c: { json: (data: unknown, status?: number) => Response },
  err: unknown
): Response | null {
  if (err instanceof WalletServiceError) {
    return c.json({ error: err.message, code: err.code }, err.status);
  }
  return null;
}

/**
 * GET /api/v1/web/wallets?includeArchived=true|false
 */
webWalletRoutes.get('/wallets', async (c) => {
  const includeArchived = c.req.query('includeArchived') !== 'false';
  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const walletService = new WalletService(supabase);
  const result = await walletService.listManagedWallets(user.id, includeArchived);
  return c.json(result, 200);
});

/**
 * POST /api/v1/web/wallets
 */
webWalletRoutes.post('/wallets', async (c) => {
  const parsed = await parseJsonBody(c, CreateWalletSchema, 'Data dompet tidak valid.');
  if (!parsed.ok) return parsed.response;

  const idempCheck = validateIdempotencyKeyHeader(c.req.header('Idempotency-Key'));
  if (!idempCheck.valid) {
    return c.json({ error: idempCheck.error, code: 'INVALID_IDEMPOTENCY_KEY' }, 400);
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const requestHash = idempCheck.key
    ? await computeSha256Hex(JSON.stringify(parsed.data))
    : '';

  const walletService = new WalletService(supabase);
  const idemRes = await executeIdempotent({
    supabase,
    userId: user.id,
    key: idempCheck.key,
    endpoint: 'POST /api/v1/web/wallets',
    requestHash,
    staleSeconds: 60,
    scheduleBackground: (task) => scheduleBackgroundTask(c, task),
    execute: async () => {
      try {
        const wallet = await walletService.createWallet(user.id, parsed.data);
        return { status: 201, body: { wallet } };
      } catch (err) {
        if (err instanceof WalletServiceError) {
          return {
            status: err.status,
            body: { error: err.message, code: err.code },
          };
        }
        throw err;
      }
    },
  });

  return sendIdempotentResponse(c, idemRes);
});

/**
 * PATCH /api/v1/web/wallets/:id
 */
webWalletRoutes.patch('/wallets/:id', async (c) => {
  const walletId = c.req.param('id');
  if (!isValidUuid(walletId)) {
    return c.json({ error: 'ID dompet tidak valid.' }, 400);
  }

  const parsed = await parseJsonBody(c, UpdateWalletSchema, 'Data dompet tidak valid.');
  if (!parsed.ok) return parsed.response;

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const walletService = new WalletService(supabase);
  try {
    const wallet = await walletService.updateWallet(user.id, walletId, parsed.data);
    return c.json({ wallet }, 200);
  } catch (err) {
    const handled = handleWalletServiceError(c as never, err);
    if (handled) return handled;
    throw err;
  }
});

/**
 * POST /api/v1/web/wallets/:id/set-default
 */
webWalletRoutes.post('/wallets/:id/set-default', async (c) => {
  const walletId = c.req.param('id');
  if (!isValidUuid(walletId)) {
    return c.json({ error: 'ID dompet tidak valid.' }, 400);
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const walletService = new WalletService(supabase);
  try {
    const result = await walletService.setDefaultWallet(user.id, walletId);
    return c.json(result, 200);
  } catch (err) {
    const handled = handleWalletServiceError(c as never, err);
    if (handled) return handled;
    throw err;
  }
});
