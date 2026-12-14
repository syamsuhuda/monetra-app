import { Hono } from 'hono';
import { z } from 'zod';
import {
  InsufficientBalanceError,
  WalletArchivedError,
  toInsufficientBalanceHttpPayload,
} from '../../lib/insufficientBalance';
import {
  computeSha256Hex,
  executeIdempotent,
  validateIdempotencyKeyHeader,
} from '../../services/idempotencyService';
import { findRecentDuplicateTransaction } from '../../services/transactions/duplicateGuard';
import {
  getCurrentWibMonth,
  getWibDayRange,
  getWibMonthRange,
} from '../../utils/wibDate';
import type { Env } from '../../types/env';
import {
  isValidUuid,
  parseJsonBody,
  resolveWebContext,
  scheduleBackgroundTask,
  sendIdempotentResponse,
} from './helpers';

export const webTransactionRoutes = new Hono<{ Bindings: Env }>();

export const MAX_SAFE_AMOUNT = 1_000_000_000_000;
const MAX_SEARCH_QUERY_LENGTH = 100;

async function isCategoryAccessibleToUser(
  supabase: ReturnType<typeof import('../../lib/supabase').createSupabaseAdmin>,
  userId: string,
  categoryId: string,
  expectedType?: 'income' | 'expense'
): Promise<{ ok: boolean; reason?: 'not_found' | 'type_mismatch' }> {
  const { data, error } = await supabase
    .from('categories')
    .select('id, type')
    .eq('id', categoryId)
    .or(`user_id.eq.${userId},user_id.is.null`)
    .maybeSingle();

  if (error) {
    throw new Error(`Supabase category lookup failed: ${error.code ?? 'ERR'}`);
  }
  if (!data) return { ok: false, reason: 'not_found' };
  const rowType = (data as { id?: string; type?: string }).type;
  if (expectedType && rowType && rowType !== expectedType) {
    return { ok: false, reason: 'type_mismatch' };
  }
  return { ok: true };
}

const CreateTransactionSchema = z
  .object({
    description: z.string().trim().max(255).optional().default(''),
    amount: z
      .number({ invalid_type_error: 'Nominal harus berupa angka.' })
      .int('Nominal harus berupa bilangan bulat.')
      .positive('Nominal harus lebih dari 0.')
      .max(MAX_SAFE_AMOUNT, 'Nominal melebihi batas maksimum aman (Rp1 triliun).'),
    type: z.enum(['income', 'expense', 'transfer']),
    categoryId: z.string().uuid('Kategori tidak valid.').nullable().optional(),
    walletId: z.string().uuid('Dompet tidak valid.'),
    toWalletId: z.string().uuid('Dompet tujuan tidak valid.').nullable().optional(),
    adminFee: z
      .number({ invalid_type_error: 'Biaya admin harus berupa angka.' })
      .int('Biaya admin harus berupa bilangan bulat.')
      .min(0, 'Biaya admin tidak boleh negatif.')
      .max(MAX_SAFE_AMOUNT, 'Biaya admin melebihi batas maksimum aman.')
      .optional()
      .default(0),
    transactionDate: z
      .string()
      .datetime({ offset: true, message: 'Format tanggal tidak valid.' })
      .nullable()
      .optional(),
    allowDuplicate: z.boolean().optional().default(false),
  })
  .superRefine((data, ctx) => {
    if (data.type === 'transfer') {
      if (!data.toWalletId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Dompet tujuan wajib dipilih.',
          path: ['toWalletId'],
        });
      } else if (data.toWalletId === data.walletId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Dompet asal dan tujuan tidak boleh sama.',
          path: ['toWalletId'],
        });
      }
    } else if (!data.description || data.description.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Deskripsi tidak boleh kosong.',
        path: ['description'],
      });
    }
  });

const TransferTransactionSchema = z
  .object({
    fromWalletId: z.string().uuid('Dompet asal tidak valid.'),
    toWalletId: z.string().uuid('Dompet tujuan tidak valid.'),
    amount: z
      .number({ invalid_type_error: 'Nominal harus berupa angka.' })
      .int('Nominal harus berupa bilangan bulat.')
      .positive('Nominal harus lebih dari 0.')
      .max(MAX_SAFE_AMOUNT, 'Nominal melebihi batas maksimum aman (Rp1 triliun).'),
    adminFee: z
      .number({ invalid_type_error: 'Biaya admin harus berupa angka.' })
      .int('Biaya admin harus berupa bilangan bulat.')
      .min(0, 'Biaya admin tidak boleh negatif.')
      .max(MAX_SAFE_AMOUNT, 'Biaya admin melebihi batas maksimum aman.')
      .optional()
      .default(0),
    description: z.string().trim().max(255).optional().default(''),
    transactionDate: z
      .string()
      .datetime({ offset: true, message: 'Format tanggal tidak valid.' })
      .nullable()
      .optional(),
  })
  .refine((d) => d.fromWalletId !== d.toWalletId, {
    message: 'Dompet asal dan tujuan tidak boleh sama.',
    path: ['toWalletId'],
  });

const UpdateTransactionSchema = z.object({
  description: z.string().trim().min(1, 'Deskripsi tidak boleh kosong.').max(255),
  amount: z
    .number({ invalid_type_error: 'Nominal harus berupa angka.' })
    .int('Nominal harus berupa bilangan bulat.')
    .positive('Nominal harus lebih dari 0.')
    .max(MAX_SAFE_AMOUNT, 'Nominal melebihi batas maksimum aman (Rp1 triliun).'),
  type: z.enum(['income', 'expense', 'transfer', 'adjustment', 'talangan', 'pelunasan']),
  categoryId: z.string().uuid('Kategori tidak valid.').nullable().optional(),
  walletId: z.string().uuid('Dompet tidak valid.'),
  transactionDate: z.string().datetime({ offset: true, message: 'Format tanggal tidak valid.' }),
  expectedUpdatedAt: z.string().trim().min(1).optional(),
});

/**
 * GET /api/v1/web/categories
 * Lightweight endpoint returning accessible categories (system + user-owned) for QuickAdd & selectors.
 */
webTransactionRoutes.get('/categories', async (c) => {
  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const { data, error } = await supabase
    .from('categories')
    .select('id, name, slug, type, icon')
    .or(`user_id.eq.${user.id},user_id.is.null`)
    .order('name', { ascending: true });

  if (error) {
    console.error('[supabase] GET /categories failed:', error);
    return c.json({ error: 'Gagal memuat daftar kategori.' }, 500);
  }

  const categories = (data ?? []).map((cat) => ({
    id: String(cat.id),
    name: String(cat.name),
    slug: String(cat.slug),
    type: cat.type as 'income' | 'expense' | 'transfer',
    icon: (cat.icon as string | null) ?? null,
  }));

  return c.json({ categories }, 200);
});

/**
 * GET /api/v1/web/transactions
 * Lists transactions in a WIB month with search, wallet/category/type filters, active summary & pagination.
 */
webTransactionRoutes.get('/transactions', async (c) => {
  const dateParam = c.req.query('date')?.trim() || undefined;
  if (dateParam) {
    try {
      getWibDayRange(dateParam);
    } catch {
      return c.json({ error: 'Format tanggal tidak valid. Gunakan YYYY-MM-DD.' }, 400);
    }
  }

  const monthParam = dateParam
    ? dateParam.slice(0, 7)
    : c.req.query('month')?.trim() || getCurrentWibMonth();

  try {
    getWibMonthRange(monthParam);
  } catch {
    return c.json({ error: 'Format bulan tidak valid. Gunakan YYYY-MM.' }, 400);
  }

  const rawScope = c.req.query('scope')?.trim() || 'month';
  if (rawScope !== 'month' && rawScope !== 'all') {
    return c.json({ error: 'Parameter scope tidak valid. Gunakan month atau all.' }, 400);
  }

  const walletId = c.req.query('walletId')?.trim() || undefined;
  if (walletId && !isValidUuid(walletId)) {
    return c.json({ error: 'Format walletId tidak valid.' }, 400);
  }

  const rawType = c.req.query('type')?.trim() || 'all';
  if (!['all', 'income', 'expense', 'transfer', 'adjustment'].includes(rawType)) {
    return c.json({ error: 'Filter tipe transaksi tidak valid.' }, 400);
  }

  const rawLimit = c.req.query('limit');
  const rawOffset = c.req.query('offset');
  const limit = rawLimit ? Number.parseInt(rawLimit, 10) : 50;
  const offset = rawOffset ? Number.parseInt(rawOffset, 10) : 0;

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    return c.json({ error: 'Parameter limit harus antara 1 sampai 100.' }, 400);
  }
  if (!Number.isInteger(offset) || offset < 0) {
    return c.json({ error: 'Parameter offset tidak valid.' }, 400);
  }

  const rawQuery = c.req.query('q')?.trim() || undefined;
  if (rawQuery && rawQuery.length > MAX_SEARCH_QUERY_LENGTH) {
    return c.json(
      { error: `Kata kunci pencarian maksimal ${MAX_SEARCH_QUERY_LENGTH} karakter.` },
      400
    );
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { txService, user } = resolvedCtx.ctx;

  const result = await txService.listWebTransactions(user.id, {
    month: monthParam,
    date: dateParam,
    scope: rawScope as 'month' | 'all',
    q: rawQuery,
    walletId,
    category: c.req.query('category')?.trim() || undefined,
    type: rawType as 'all' | 'income' | 'expense' | 'transfer' | 'adjustment',
    limit,
    offset,
  });

  return c.json(result, 200);
});

/**
 * POST /api/v1/web/transactions
 * Creates a manual transaction with Idempotency-Key replay and 120s soft near-duplicate guard.
 */
webTransactionRoutes.post('/transactions', async (c) => {
  const idempCheck = validateIdempotencyKeyHeader(c.req.header('Idempotency-Key'));
  if (!idempCheck.valid) {
    return c.json({ error: idempCheck.error }, 400);
  }

  const parsed = await parseJsonBody(
    c,
    CreateTransactionSchema,
    'Data transaksi tidak valid.'
  );
  if (!parsed.ok) return parsed.response;

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, txService, user } = resolvedCtx.ctx;

  const requestHash = idempCheck.key
    ? await computeSha256Hex(JSON.stringify(parsed.data))
    : '';

  const idemRes = await executeIdempotent({
    supabase,
    userId: user.id,
    key: idempCheck.key,
    endpoint: 'POST /api/v1/web/transactions',
    requestHash,
    scheduleBackground: (task) => scheduleBackgroundTask(c, task),
    execute: async () => {
      if (parsed.data.type === 'transfer') {
        const activeWallets = await txService.getUserWallets(user.id);
        const fromWallet = activeWallets.find((w) => w.id === parsed.data.walletId);
        const toWallet = activeWallets.find((w) => w.id === parsed.data.toWalletId);
        if (!fromWallet || !toWallet) {
          return {
            status: 404,
            body: { error: 'Dompet asal atau tujuan tidak ditemukan atau sedang diarsipkan.' },
          };
        }
        const totalRequired = parsed.data.amount + (parsed.data.adminFee ?? 0);
        if (fromWallet.current_balance < totalRequired) {
          const insufficient = new InsufficientBalanceError({
            walletName: fromWallet.name,
            currentBalance: fromWallet.current_balance,
            requiredAmount: totalRequired,
            shortfall: totalRequired - Math.max(0, fromWallet.current_balance),
            operation: 'transfer',
          });
          return {
            status: 422,
            body: toInsufficientBalanceHttpPayload(insufficient),
          };
        }
        const transferDesc =
          parsed.data.description?.trim() ||
          `Transfer ${fromWallet.name} -> ${toWallet.name}`;
        try {
          const rec = await txService.transferBetweenWallets({
            userId: user.id,
            fromWalletId: fromWallet.id,
            toWalletId: toWallet.id,
            amount: parsed.data.amount,
            adminFee: parsed.data.adminFee ?? 0,
            description: transferDesc,
            source: 'web',
            externalMessageId: idempCheck.key
              ? `web_trf_${idempCheck.key}`.slice(0, 120)
              : `web_trf_${crypto.randomUUID()}`,
            transactionDate: parsed.data.transactionDate ?? null,
          });
          return { status: 201, body: { transaction: rec } };
        } catch (err) {
          if (err instanceof InsufficientBalanceError) {
            return { status: 422, body: toInsufficientBalanceHttpPayload(err) };
          }
          if (err instanceof WalletArchivedError) {
            return { status: 400, body: { error: err.message } };
          }
          throw err;
        }
      }

      const requestStartedAtIso = new Date().toISOString();
      if (!parsed.data.allowDuplicate) {
        const existing = await findRecentDuplicateTransaction({
          supabase,
          userId: user.id,
          type: parsed.data.type,
          amount: parsed.data.amount,
          walletId: parsed.data.walletId,
          description: parsed.data.description,
          categoryId: parsed.data.categoryId ?? null,
          requestStartedAtIso,
        });
        if (existing) {
          return {
            status: 409,
            body: {
              error: 'Transaksi identik baru saja tercatat. Tetap simpan lagi?',
              code: 'DUPLICATE_TRANSACTION_DETECTED',
              existingTransaction: existing,
            },
          };
        }
      }

      if (parsed.data.categoryId) {
        const catCheck = await isCategoryAccessibleToUser(
          supabase,
          user.id,
          parsed.data.categoryId,
          parsed.data.type
        );
        if (!catCheck.ok) {
          return {
            status: 400,
            body: {
              error:
                catCheck.reason === 'type_mismatch'
                  ? 'Kategori tidak sesuai dengan tipe transaksi (Pemasukan/Pengeluaran).'
                  : 'Kategori tidak ditemukan atau tidak valid.',
            },
          };
        }
      }

      const category = parsed.data.categoryId
        ? { id: parsed.data.categoryId }
        : await txService.resolveCategory(
            user.id,
            parsed.data.type,
            null,
            parsed.data.description
          );

      if (parsed.data.type === 'expense') {
        const activeWallets = await txService.getUserWallets(user.id);
        const sourceWallet = activeWallets.find((w) => w.id === parsed.data.walletId);
        if (sourceWallet && sourceWallet.current_balance < parsed.data.amount) {
          const insufficient = new InsufficientBalanceError({
            walletName: sourceWallet.name,
            currentBalance: sourceWallet.current_balance,
            requiredAmount: parsed.data.amount,
            shortfall: parsed.data.amount - Math.max(0, sourceWallet.current_balance),
            operation: 'outflow',
          });
          return {
            status: 422,
            body: toInsufficientBalanceHttpPayload(insufficient),
          };
        }
      }

      try {
        const rec = await txService.recordTransaction({
          userId: user.id,
          walletId: parsed.data.walletId,
          categoryId: category.id,
          type: parsed.data.type,
          amount: parsed.data.amount,
          description: parsed.data.description,
          source: 'web',
          externalMessageId: idempCheck.key
            ? `web_tx_${idempCheck.key}`.slice(0, 128)
            : `web_tx_${crypto.randomUUID()}`,
          transactionDate: parsed.data.transactionDate ?? null,
        });

        return { status: 201, body: { transaction: rec } };
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return { status: 422, body: toInsufficientBalanceHttpPayload(err) };
        }
        if (err instanceof WalletArchivedError) {
          return { status: 400, body: { error: err.message } };
        }
        if (err instanceof Error && err.message === 'CATEGORY_TYPE_MISMATCH') {
          return {
            status: 400,
            body: {
              error: 'Kategori tidak sesuai dengan tipe transaksi (Pemasukan/Pengeluaran).',
            },
          };
        }
        throw err;
      }
    },
  });

  return sendIdempotentResponse(c, idemRes);
});

/**
 * POST /api/v1/web/transactions/transfer
 * Dedicated manual transfer endpoint invoking atomic transfer_between_wallets RPC.
 */
webTransactionRoutes.post('/transactions/transfer', async (c) => {
  const idempCheck = validateIdempotencyKeyHeader(c.req.header('Idempotency-Key'));
  if (!idempCheck.valid) {
    return c.json({ error: idempCheck.error }, 400);
  }

  const parsed = await parseJsonBody(
    c,
    TransferTransactionSchema,
    'Data transfer tidak valid.'
  );
  if (!parsed.ok) return parsed.response;

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, txService, user } = resolvedCtx.ctx;

  const requestHash = idempCheck.key
    ? await computeSha256Hex(JSON.stringify(parsed.data))
    : '';

  const idemRes = await executeIdempotent({
    supabase,
    userId: user.id,
    key: idempCheck.key,
    endpoint: 'POST /api/v1/web/transactions/transfer',
    requestHash,
    scheduleBackground: (task) => scheduleBackgroundTask(c, task),
    execute: async () => {
      const activeWallets = await txService.getUserWallets(user.id);
      const fromWallet = activeWallets.find((w) => w.id === parsed.data.fromWalletId);
      const toWallet = activeWallets.find((w) => w.id === parsed.data.toWalletId);
      if (!fromWallet || !toWallet) {
        return {
          status: 404,
          body: { error: 'Dompet asal atau tujuan tidak ditemukan atau sedang diarsipkan.' },
        };
      }
      const totalRequired = parsed.data.amount + (parsed.data.adminFee ?? 0);
      if (fromWallet.current_balance < totalRequired) {
        const insufficient = new InsufficientBalanceError({
          walletName: fromWallet.name,
          currentBalance: fromWallet.current_balance,
          requiredAmount: totalRequired,
          shortfall: totalRequired - Math.max(0, fromWallet.current_balance),
          operation: 'transfer',
        });
        return {
          status: 422,
          body: toInsufficientBalanceHttpPayload(insufficient),
        };
      }
      const transferDesc =
        parsed.data.description?.trim() ||
        `Transfer ${fromWallet.name} -> ${toWallet.name}`;
      try {
        const rec = await txService.transferBetweenWallets({
          userId: user.id,
          fromWalletId: fromWallet.id,
          toWalletId: toWallet.id,
          amount: parsed.data.amount,
          adminFee: parsed.data.adminFee ?? 0,
          description: transferDesc,
          source: 'web',
          externalMessageId: idempCheck.key
            ? `web_trf_${idempCheck.key}`.slice(0, 120)
            : `web_trf_${crypto.randomUUID()}`,
          transactionDate: parsed.data.transactionDate ?? null,
        });
        return { status: 201, body: { transaction: rec } };
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          return { status: 422, body: toInsufficientBalanceHttpPayload(err) };
        }
        if (err instanceof WalletArchivedError) {
          return { status: 400, body: { error: err.message } };
        }
        if (err instanceof Error && err.message === 'CATEGORY_TYPE_MISMATCH') {
          return {
            status: 400,
            body: {
              error: 'Kategori tidak sesuai dengan tipe transaksi (Pemasukan/Pengeluaran).',
            },
          };
        }
        throw err;
      }
    },
  });

  return sendIdempotentResponse(c, idemRes);
});

/**
 * PATCH /api/v1/web/transactions/:id
 * Atomically updates a transaction and recalculates affected wallet balances.
 */
webTransactionRoutes.patch('/transactions/:id', async (c) => {
  const txId = c.req.param('id');
  if (!isValidUuid(txId)) {
    return c.json({ error: 'ID transaksi tidak valid.' }, 400);
  }

  const parsed = await parseJsonBody(c, UpdateTransactionSchema, 'Data transaksi tidak valid.');
  if (!parsed.ok) return parsed.response;

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, txService, user } = resolvedCtx.ctx;

  if (parsed.data.categoryId) {
    const expectedCatType =
      parsed.data.type === 'expense' || parsed.data.type === 'income'
        ? parsed.data.type
        : undefined;
    const catCheck = await isCategoryAccessibleToUser(
      supabase,
      user.id,
      parsed.data.categoryId,
      expectedCatType
    );
    if (!catCheck.ok) {
      return c.json(
        {
          error:
            catCheck.reason === 'type_mismatch'
              ? 'Kategori tidak sesuai dengan tipe transaksi (Pemasukan/Pengeluaran).'
              : 'Kategori tidak ditemukan atau tidak valid.',
        },
        400
      );
    }
  }

  if (parsed.data.expectedUpdatedAt && typeof supabase.from === 'function') {
    const { data: currentTx, error: txCheckErr } = await supabase
      .from('transactions')
      .select('id, updated_at, created_at')
      .eq('id', txId)
      .eq('user_id', user.id)
      .is('deleted_at', null)
      .maybeSingle();
    if (!txCheckErr && currentTx) {
      const rec = currentTx as { updated_at?: string | null; created_at?: string | null };
      const currentStamp = rec.updated_at || rec.created_at || '';
      if (currentStamp && currentStamp !== parsed.data.expectedUpdatedAt) {
        return c.json(
          {
            error:
              'Transaksi ini baru saja diubah dari perangkat lain. Muat ulang riwayat lalu coba lagi ya.',
            code: 'CONFLICT_STALE_DATA',
          },
          409
        );
      }
    }
  }

  try {
    const result = await txService.updateTransactionAtomic({
      userId: user.id,
      txId,
      description: parsed.data.description,
      amount: parsed.data.amount,
      type: parsed.data.type,
      categoryId: parsed.data.categoryId ?? null,
      walletId: parsed.data.walletId,
      transactionDate: parsed.data.transactionDate,
    });
    return c.json(result, 200);
  } catch (err) {
    if (err instanceof InsufficientBalanceError) {
      return c.json(toInsufficientBalanceHttpPayload(err), 422);
    }
    if (err instanceof WalletArchivedError) {
      return c.json({ error: err.message }, 400);
    }
    const message = err instanceof Error ? err.message : '';
    if (message === 'TRANSFER_EDIT_UNSUPPORTED') {
      return c.json(
        {
          error:
            'Nominal, dompet, dan tipe transaksi transfer, penyesuaian saldo, talangan, atau pelunasan tidak dapat diubah. Hanya deskripsi, kategori, dan tanggal yang dapat diperbarui.',
        },
        400
      );
    }
    if (message === 'TX_NOT_FOUND') {
      return c.json({ error: 'Transaksi tidak ditemukan.' }, 404);
    }
    if (message === 'WALLET_NOT_FOUND') {
      return c.json({ error: 'Dompet tidak ditemukan.' }, 404);
    }
    if (message === 'CATEGORY_NOT_FOUND') {
      return c.json({ error: 'Kategori tidak ditemukan atau tidak valid.' }, 400);
    }
    if (message === 'CATEGORY_TYPE_MISMATCH') {
      return c.json(
        { error: 'Kategori tidak sesuai dengan tipe transaksi (Pemasukan/Pengeluaran).' },
        400
      );
    }
    if (message === 'INVALID_AMOUNT' || message === 'INVALID_TYPE') {
      return c.json({ error: 'Nominal atau tipe transaksi tidak valid.' }, 400);
    }
    throw err;
  }
});

/**
 * DELETE /api/v1/web/transactions/:id
 * Atomically deletes a transaction and restores affected wallet balances.
 */
webTransactionRoutes.delete('/transactions/:id', async (c) => {
  const txId = c.req.param('id');
  if (!isValidUuid(txId)) {
    return c.json({ error: 'ID transaksi tidak valid.' }, 400);
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { txService, user } = resolvedCtx.ctx;

  try {
    const result = await txService.deleteTransactionAtomic(user.id, txId);
    if (!result.deleted) {
      return c.json({ error: 'Transaksi tidak ditemukan atau sudah dihapus.' }, 404);
    }

    return c.json(
      {
        deletedId: result.deletedId,
        updatedWallets: result.updatedWallets,
      },
      200
    );
  } catch (err) {
    if (err instanceof InsufficientBalanceError) {
      return c.json(toInsufficientBalanceHttpPayload(err), 422);
    }
    if (err instanceof WalletArchivedError) {
      return c.json({ error: err.message }, 400);
    }
    const message = err instanceof Error ? err.message : '';
    if (message === 'TALANGAN_DELETE_UNSUPPORTED') {
      return c.json(
        {
          error:
            'Transaksi talangan/pelunasan tidak dapat dihapus langsung dari Riwayat agar catatan Hutang/Piutang tetap sinkron. Kelola melalui menu Hutang & Piutang.',
        },
        400
      );
    }
    throw err;
  }
});
