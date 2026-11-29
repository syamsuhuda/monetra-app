import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizeExpenseCategory } from '../constants/categories';
import { formatRupiah } from '../lib/formatter';
import { getCurrentWibMonth, getWibMonthRange } from '../utils/wibDate';

export type BudgetStatus = 'safe' | 'warning' | 'exceeded';

export interface BudgetStatusMetrics {
  remaining: number;
  percentage: number;
  status: BudgetStatus;
}

/**
 * Computes remaining amount, 1-decimal percentage, and threshold status:
 * - safe: < 80%
 * - warning: >= 80% and < 100%
 * - exceeded: >= 100%
 */
export function computeBudgetStatus(
  spent: number,
  monthlyLimit: number
): BudgetStatusMetrics {
  const safeLimit = Math.max(monthlyLimit, 1);
  const percentage = Math.round((spent / safeLimit) * 1000) / 10;
  const remaining = monthlyLimit - spent;
  const status: BudgetStatus =
    percentage >= 100 ? 'exceeded' : percentage >= 80 ? 'warning' : 'safe';

  return { remaining, percentage, status };
}

function formatPctLabel(percentage: number): string {
  return percentage.toFixed(1).replace(/\.0$/, '');
}

/**
 * Checks whether newly recorded expenses in `categories` hit >= 80% or >= 100%
 * of the user's configured monthly budget for the target WIB month.
 * Fail-open: logs errors and returns [] so transaction recording never fails.
 */
export async function checkExpenseBudgetWarnings(
  supabase: SupabaseClient | null | undefined,
  userId: string,
  categories: string[],
  referenceDateIso?: string | null
): Promise<string[]> {
  try {
    if (!supabase || typeof supabase.from !== 'function') return [];
    const uniqueCategories = Array.from(
      new Set(categories.map((c) => normalizeExpenseCategory(c)))
    );
    if (uniqueCategories.length === 0) return [];

    const { data: budgets, error: budgetErr } = await supabase
      .from('category_budgets')
      .select('category, monthly_limit')
      .eq('user_id', userId)
      .in('category', uniqueCategories);

    if (budgetErr) {
      console.error('[budget-warning] Failed to query category_budgets:', budgetErr);
      return [];
    }
    if (!budgets || budgets.length === 0) return [];

    const refDate =
      referenceDateIso && !Number.isNaN(Date.parse(referenceDateIso))
        ? new Date(referenceDateIso)
        : new Date();
    const targetMonth = getCurrentWibMonth(refDate);
    const { startIso, endExclusiveIso } = getWibMonthRange(targetMonth);

    const { data: txRows, error: txErr } = await supabase
      .from('transactions')
      .select('amount, categories(name)')
      .eq('user_id', userId)
      .eq('type', 'expense')
      .is('deleted_at', null)
      .gte('transaction_date', startIso)
      .lt('transaction_date', endExclusiveIso);

    if (txErr) {
      console.error('[budget-warning] Failed to query monthly expenses:', txErr);
      return [];
    }

    const spentByCategory = new Map<string, number>();
    for (const row of (txRows ?? []) as Array<{
      amount: number;
      categories?: { name?: string } | Array<{ name?: string }> | null;
    }>) {
      const catObj = Array.isArray(row.categories)
        ? row.categories[0]
        : row.categories;
      const canonical = normalizeExpenseCategory(catObj?.name);
      spentByCategory.set(
        canonical,
        (spentByCategory.get(canonical) ?? 0) + Number(row.amount ?? 0)
      );
    }

    const warnings: string[] = [];
    for (const b of budgets as Array<{ category: string; monthly_limit: number }>) {
      const limit = Number(b.monthly_limit ?? 0);
      if (limit <= 0) continue;
      const spent = spentByCategory.get(b.category) ?? 0;
      const { percentage } = computeBudgetStatus(spent, limit);
      const pctLabel = formatPctLabel(percentage);

      if (percentage >= 100) {
        warnings.push(
          `🚨 Batas ${b.category} sudah lewat (${pctLabel}%: ${formatRupiah(spent)} / ${formatRupiah(limit)}) bulan ini, Bos.`
        );
      } else if (percentage >= 80) {
        warnings.push(
          `⚠️ Batas ${b.category} sudah terpakai ${pctLabel}% (${formatRupiah(spent)} / ${formatRupiah(limit)}) bulan ini, Bos.`
        );
      }
    }

    return warnings;
  } catch (err) {
    console.error('[budget-warning] Unexpected error:', err);
    return [];
  }
}
