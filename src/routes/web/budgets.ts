import { Hono } from 'hono';
import { z } from 'zod';
import { EXPENSE_CATEGORIES } from '../../constants/categories';
import {
  deleteCategoryBudget,
  upsertCategoryBudget,
} from '../../services/budgetService';
import type { Env } from '../../types/env';
import { isValidUuid, parseJsonBody, resolveWebContext } from './helpers';

export const webBudgetRoutes = new Hono<{ Bindings: Env }>();

const UpsertBudgetSchema = z.object({
  category: z.enum(EXPENSE_CATEGORIES, {
    errorMap: () => ({ message: 'Kategori harus berasal dari daftar kategori pengeluaran kanonik.' }),
  }),
  monthlyLimit: z
    .number({ invalid_type_error: 'Batas budget harus berupa angka.' })
    .int('Batas budget harus bilangan bulat.')
    .positive('Batas budget harus lebih dari 0.')
    .max(1_000_000_000_000, 'Batas budget melebihi batas maksimum aman (Rp1 triliun).')
    .refine((val) => Number.isSafeInteger(val), 'Batas budget terlalu besar.'),
});

/**
 * PUT /api/v1/web/budgets
 */
webBudgetRoutes.put('/budgets', async (c) => {
  const parsed = await parseJsonBody(c, UpsertBudgetSchema, 'Data budget tidak valid.');
  if (!parsed.ok) return parsed.response;

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const saved = await upsertCategoryBudget(
    supabase,
    user.id,
    parsed.data.category,
    parsed.data.monthlyLimit
  );
  return c.json({ budget: saved }, 200);
});

/**
 * DELETE /api/v1/web/budgets/:id
 */
webBudgetRoutes.delete('/budgets/:id', async (c) => {
  const budgetId = c.req.param('id');
  if (!isValidUuid(budgetId)) {
    return c.json({ error: 'ID budget tidak valid.' }, 400);
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const res = await deleteCategoryBudget(supabase, user.id, budgetId);
  if (!res.deleted) {
    return c.json({ error: 'Budget tidak ditemukan.' }, 404);
  }

  return c.json({ deletedId: budgetId }, 200);
});
