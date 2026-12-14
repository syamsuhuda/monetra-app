import { Hono } from 'hono';
import { z } from 'zod';
import { getWebDashboard } from '../../services/budgetService';
import {
  type DashboardTrendMode,
  getDashboardAnalytics,
  updateEmergencyFundTargetMonths,
} from '../../services/dashboardAnalyticsService';
import { getCurrentWibMonth, getWibMonthRange } from '../../utils/wibDate';
import type { Env } from '../../types/env';
import { parseJsonBody, resolveWebContext } from './helpers';

export const webDashboardRoutes = new Hono<{ Bindings: Env }>();

const EmergencyFundTargetSchema = z.object({
  targetMonths: z
    .number({ invalid_type_error: 'Target bulan harus berupa angka.' })
    .int('Target bulan harus bilangan bulat.')
    .min(1, 'Target dana darurat minimal 1 bulan.')
    .max(60, 'Target dana darurat maksimal 60 bulan.'),
});

/**
 * GET /api/v1/web/dashboard?month=YYYY-MM
 */
webDashboardRoutes.get('/dashboard', async (c) => {
  const monthParam = c.req.query('month')?.trim() || getCurrentWibMonth();
  try {
    getWibMonthRange(monthParam);
  } catch {
    return c.json({ error: 'Format bulan tidak valid. Gunakan YYYY-MM.' }, 400);
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const dashboard = await getWebDashboard(supabase, user.id, monthParam);
  return c.json(dashboard, 200);
});

/**
 * GET /api/v1/web/dashboard/analytics?month=YYYY-MM&trendMode=6m|7d
 */
webDashboardRoutes.get('/dashboard/analytics', async (c) => {
  const monthParam = c.req.query('month')?.trim() || getCurrentWibMonth();
  try {
    getWibMonthRange(monthParam);
  } catch {
    return c.json({ error: 'Format bulan tidak valid. Gunakan YYYY-MM.' }, 400);
  }

  const rawTrendMode = c.req.query('trendMode')?.trim() || '6m';
  if (rawTrendMode !== '6m' && rawTrendMode !== '7d') {
    return c.json(
      { error: 'Parameter trendMode tidak valid. Gunakan 6m atau 7d.' },
      400
    );
  }
  const trendMode: DashboardTrendMode = rawTrendMode;

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const analytics = await getDashboardAnalytics(supabase, user.id, {
    month: monthParam,
    trendMode,
  });
  return c.json(analytics, 200);
});

/**
 * PATCH /api/v1/web/dashboard/emergency-fund-target
 */
webDashboardRoutes.patch('/dashboard/emergency-fund-target', async (c) => {
  const parsed = await parseJsonBody(
    c,
    EmergencyFundTargetSchema,
    'Target dana darurat tidak valid.'
  );
  if (!parsed.ok) return parsed.response;

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const targetMonths = await updateEmergencyFundTargetMonths(
    supabase,
    user.id,
    parsed.data.targetMonths
  );
  return c.json({ ok: true, targetMonths }, 200);
});
