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
    const uniqueCategorySet = new Set(
      categories.map((c) => normalizeExpenseCategory(c))
    );
    if (uniqueCategorySet.size === 0) return [];

    const uniqueCanonical = Array.from(uniqueCategorySet);
    const { data: rawBudgets, error: budgetErr } = await supabase
      .from('category_budgets')
      .select('category, monthly_limit')
      .eq('user_id', userId)
      .in('category', uniqueCanonical);

    if (budgetErr) {
      console.error('[budget-warning] Failed to query category_budgets:', budgetErr);
      return [];
    }
    const budgets = ((rawBudgets ?? []) as Array<{ category: string; monthly_limit: number }>).filter(
      (b) => uniqueCategorySet.has(normalizeExpenseCategory(b.category))
    );
    if (budgets.length === 0) return [];

    const refDate =
      referenceDateIso && !Number.isNaN(Date.parse(referenceDateIso))
        ? new Date(referenceDateIso)
        : new Date();
    const targetMonth = getCurrentWibMonth(refDate);
    const { startIso, endExclusiveIso } = getWibMonthRange(targetMonth);

    // Paginate deterministically so months with >1,000 expenses never truncate budget warnings
    const txRows: Array<{
      amount: number;
      categories?: { name?: string } | Array<{ name?: string }> | null;
    }> = [];
    const buildTxQuery = () => {
      const base = supabase
        .from('transactions')
        .select('amount, categories(name)')
        .eq('user_id', userId)
        .eq('type', 'expense')
        .is('deleted_at', null)
        .gte('transaction_date', startIso)
        .lt('transaction_date', endExclusiveIso) as unknown as {
          order?: (col: string, opts?: { ascending?: boolean }) => unknown;
          range?: (from: number, to: number) => Promise<{ data: typeof txRows | null; error: unknown }>;
        } & PromiseLike<{ data: typeof txRows | null; error: unknown }>;
      return (typeof base.order === 'function'
        ? base.order('id', { ascending: true })
        : base) as {
          range?: (from: number, to: number) => Promise<{ data: typeof txRows | null; error: unknown }>;
        } & PromiseLike<{ data: typeof txRows | null; error: unknown }>;
    };

    const firstTxQuery = buildTxQuery();
    if (typeof firstTxQuery.range !== 'function') {
      const { data, error: txErr } = await firstTxQuery;
      if (txErr) {
        console.error('[budget-warning] Failed to query monthly expenses:', txErr);
        return [];
      }
      if (Array.isArray(data)) txRows.push(...data);
    } else {
      const BATCH_SIZE = 1000;
      const MAX_ROWS = 10000;
      let offset = 0;
      while (txRows.length < MAX_ROWS) {
        const q = offset === 0 ? firstTxQuery : buildTxQuery();
        const batchLimit = Math.min(BATCH_SIZE, MAX_ROWS - txRows.length);
        const { data, error: txErr } = await q.range!(offset, offset + batchLimit - 1);
        if (txErr) {
          console.error('[budget-warning] Failed to query monthly expenses:', txErr);
          return [];
        }
        const batch = data ?? [];
        txRows.push(...batch);
        if (batch.length < batchLimit) break;
        offset += batch.length;
      }
    }

    const spentByCategory = new Map<string, number>();
    for (const row of txRows) {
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
    for (const b of budgets) {
      const limit = Number(b.monthly_limit ?? 0);
      if (limit <= 0) continue;
      const canonicalCategory = normalizeExpenseCategory(b.category);
      const spent = spentByCategory.get(canonicalCategory) ?? 0;
      const { percentage } = computeBudgetStatus(spent, limit);
      const pctLabel = formatPctLabel(percentage);

      if (percentage >= 100) {
        warnings.push(
          `🚨 Batas ${canonicalCategory} sudah lewat (${pctLabel}%: ${formatRupiah(spent)} / ${formatRupiah(limit)}) bulan ini, Bos.`
        );
      } else if (percentage >= 80) {
        warnings.push(
          `⚠️ Batas ${canonicalCategory} sudah terpakai ${pctLabel}% (${formatRupiah(spent)} / ${formatRupiah(limit)}) bulan ini, Bos.`
        );
      }
    }

    return warnings;
  } catch (err) {
    console.error('[budget-warning] Unexpected error:', err);
    return [];
  }
}
