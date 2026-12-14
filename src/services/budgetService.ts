import type { SupabaseClient } from '@supabase/supabase-js';
import {
  type ExpenseCategory,
  normalizeExpenseCategory,
} from '../constants/categories';
import {
  getCurrentWibDate,
  getCurrentWibMonth,
  getWibMonthRange,
} from '../utils/wibDate';
import { type BudgetStatus, computeBudgetStatus } from './budgetWarningService';

export interface DashboardBudgetItem {
  id: string;
  category: ExpenseCategory;
  monthlyLimit: number;
  spent: number;
  remaining: number;
  percentage: number;
  status: BudgetStatus;
}

export interface WebDashboardResponse {
  month: string;
  wallets: Array<{
    id: string;
    name: string;
    balance: number;
    isEmergencyFund?: boolean;
    lastReconciledAt?: string | null;
  }>;
  totalBalance: number;
  netWorth: {
    liquidBalance: number;
    totalReceivable: number;
    totalPayable: number;
    netWorth: number;
  };
  cashflow: {
    totalIncome: number;
    totalExpense: number;
    netCashflow: number;
  };
  comparison: {
    previousMonth: string;
    previousMonthExpense: number;
    expenseChangePercent: number;
  };
  dailyBurnRate: number;
  categoryBreakdown: Array<{
    category: ExpenseCategory;
    amount: number;
    percentage: number;
  }>;
  budgets: DashboardBudgetItem[];
}

function getPreviousWibMonth(month: string): string {
  const [yStr, mStr] = month.split('-');
  const y = Number.parseInt(yStr, 10);
  const m = Number.parseInt(mStr, 10) - 1;
  const d = new Date(Date.UTC(y, m - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function getElapsedDaysForMonth(month: string, now: Date = new Date()): number {
  const currentWibMonth = getCurrentWibMonth(now);
  if (month === currentWibMonth) {
    const day = Number.parseInt(getCurrentWibDate(now).slice(8, 10), 10);
    return Math.max(day, 1);
  }
  const [yStr, mStr] = month.split('-');
  const y = Number.parseInt(yStr, 10);
  const m = Number.parseInt(mStr, 10);
  return Math.max(new Date(Date.UTC(y, m, 0)).getUTCDate(), 1);
}

async function fetchAllPaginatedRows<T>(
  buildQuery: () => unknown,
  maxRows: number = 10000
): Promise<{ data: T[]; error: { code?: string; message?: string; details?: string; hint?: string } | null }> {
  const BATCH_SIZE = 1000;
  const applyDeterministicOrder = (q: unknown) => {
    const candidate = q as { order?: (col: string, opts?: { ascending?: boolean }) => unknown };
    return typeof candidate?.order === 'function'
      ? candidate.order('id', { ascending: true })
      : q;
  };

  const firstQuery = applyDeterministicOrder(buildQuery()) as {
    range?: (from: number, to: number) => Promise<{ data: T[] | null; error: { code?: string; message?: string; details?: string; hint?: string } | null }>;
  } & PromiseLike<{ data: T[] | null; error: { code?: string; message?: string; details?: string; hint?: string } | null }>;

  if (typeof firstQuery.range !== 'function') {
    const singleRes = await firstQuery;
    return { data: singleRes.data ?? [], error: singleRes.error };
  }

  const all: T[] = [];
  let offset = 0;

  while (all.length < maxRows) {
    const batchLimit = Math.min(BATCH_SIZE, maxRows - all.length);
    const q = (offset === 0 ? firstQuery : applyDeterministicOrder(buildQuery())) as {
      range: (from: number, to: number) => Promise<{ data: T[] | null; error: { code?: string; message?: string; details?: string; hint?: string } | null }>;
    };
    const { data, error } = await q.range(offset, offset + batchLimit - 1);
    if (error) {
      return { data: all, error };
    }
    const batch = data ?? [];
    all.push(...batch);
    if (batch.length < batchLimit) {
      break;
    }
    offset += batch.length;
  }

  return { data: all, error: null };
}

export async function getWebDashboard(
  supabase: SupabaseClient,
  userId: string,
  monthParam?: string
): Promise<WebDashboardResponse> {
  const now = new Date();
  const month = monthParam?.trim() || getCurrentWibMonth(now);
  const currentWibMonth = getCurrentWibMonth(now);
  const todayWibYmd = getCurrentWibDate(now);
  const { startIso, endExclusiveIso } = getWibMonthRange(month);
  const previousMonth = getPreviousWibMonth(month);
  const prevRange = getWibMonthRange(previousMonth);

  const [walletsRes, currTxRes, prevTxRes, budgetsRes, debtsRes] = await Promise.all([
    supabase
      .from('wallets')
      .select('id, name, current_balance, is_emergency_fund, last_reconciled_at')
      .eq('user_id', userId)
      .eq('is_archived', false)
      .order('created_at', { ascending: true }),
    fetchAllPaginatedRows<{
      type: string;
      amount: number;
      transaction_date?: string | null;
      categories?: { name?: string } | Array<{ name?: string }> | null;
    }>(() =>
      supabase
        .from('transactions')
        .select('type, amount, transaction_date, categories(name)')
        .eq('user_id', userId)
        .is('deleted_at', null)
        .gte('transaction_date', startIso)
        .lt('transaction_date', endExclusiveIso)
    ),
    fetchAllPaginatedRows<{ amount?: number }>(() =>
      supabase
        .from('transactions')
        .select('amount')
        .eq('user_id', userId)
        .eq('type', 'expense')
        .is('deleted_at', null)
        .gte('transaction_date', prevRange.startIso)
        .lt('transaction_date', prevRange.endExclusiveIso)
    ),
    supabase
      .from('category_budgets')
      .select('id, category, monthly_limit')
      .eq('user_id', userId)
      .order('category', { ascending: true }),
    supabase
      .from('debts')
      .select('direction, total_amount, paid_amount')
      .eq('user_id', userId)
      .in('status', ['unpaid', 'partial']),
  ]);

  if (walletsRes.error) {
    console.error('[supabase] dashboard wallets failed:', {
      code: walletsRes.error.code,
      message: walletsRes.error.message,
      details: walletsRes.error.details,
      hint: walletsRes.error.hint,
    });
    throw new Error(`Supabase dashboard wallets failed: ${walletsRes.error.code ?? 'ERR'}`);
  }
  if (currTxRes.error) {
    console.error('[supabase] dashboard transactions failed:', {
      code: currTxRes.error.code,
      message: currTxRes.error.message,
      details: currTxRes.error.details,
      hint: currTxRes.error.hint,
    });
    throw new Error(`Supabase dashboard transactions failed: ${currTxRes.error.code ?? 'ERR'}`);
  }
  if (prevTxRes.error) {
    console.error('[supabase] dashboard prev transactions failed:', {
      code: prevTxRes.error.code,
      message: prevTxRes.error.message,
      details: prevTxRes.error.details,
      hint: prevTxRes.error.hint,
    });
    throw new Error(`Supabase dashboard prev transactions failed: ${prevTxRes.error.code ?? 'ERR'}`);
  }
  if (budgetsRes.error) {
    console.error('[supabase] dashboard budgets failed:', {
      code: budgetsRes.error.code,
      message: budgetsRes.error.message,
      details: budgetsRes.error.details,
      hint: budgetsRes.error.hint,
    });
    throw new Error(`Supabase dashboard budgets failed: ${budgetsRes.error.code ?? 'ERR'}`);
  }
  if (debtsRes.error) {
    console.error('[supabase] dashboard debts failed:', {
      code: debtsRes.error.code,
      message: debtsRes.error.message,
      details: debtsRes.error.details,
      hint: debtsRes.error.hint,
    });
    throw new Error(`Supabase dashboard debts failed: ${debtsRes.error.code ?? 'ERR'}`);
  }

  const wallets = (walletsRes.data ?? []).map((w) => {
    const rec = w as {
      id: unknown;
      name: unknown;
      current_balance?: number;
      is_emergency_fund?: boolean;
      last_reconciled_at?: string | null;
    };
    return {
      id: String(rec.id),
      name: String(rec.name),
      balance: Number(rec.current_balance ?? 0),
      ...(rec.is_emergency_fund !== undefined
        ? { isEmergencyFund: Boolean(rec.is_emergency_fund) }
        : {}),
      ...(rec.last_reconciled_at !== undefined
        ? { lastReconciledAt: rec.last_reconciled_at ?? null }
        : {}),
    };
  });
  const totalBalance = wallets.reduce((sum, w) => sum + w.balance, 0);

  let totalIncome = 0;
  let totalExpense = 0;
  let burnRateExpense = 0;
  const spentByCategory = new Map<ExpenseCategory, number>();

  for (const row of (currTxRes.data ?? []) as Array<{
    type: string;
    amount: number;
    transaction_date?: string | null;
    categories?: { name?: string } | Array<{ name?: string }> | null;
  }>) {
    const amount = Number(row.amount ?? 0);
    if (row.type === 'income') {
      totalIncome += amount;
    } else if (row.type === 'expense') {
      totalExpense += amount;
      const txYmd = row.transaction_date
        ? getCurrentWibDate(new Date(row.transaction_date))
        : '';
      if (month !== currentWibMonth || !txYmd || txYmd <= todayWibYmd) {
        burnRateExpense += amount;
      }
      const catObj = Array.isArray(row.categories)
        ? row.categories[0]
        : row.categories;
      const canonical = normalizeExpenseCategory(catObj?.name);
      spentByCategory.set(
        canonical,
        (spentByCategory.get(canonical) ?? 0) + amount
      );
    }
  }

  const previousMonthExpense = (prevTxRes.data ?? []).reduce(
    (sum, r) => sum + Number((r as { amount?: number }).amount ?? 0),
    0
  );

  let expenseChangePercent = 0;
  if (previousMonthExpense === 0) {
    expenseChangePercent = totalExpense > 0 ? 100 : 0;
  } else {
    expenseChangePercent =
      Math.round(
        ((totalExpense - previousMonthExpense) * 1000) / previousMonthExpense
      ) / 10;
  }

  const elapsedDays = getElapsedDaysForMonth(month, now);
  const dailyBurnRate = Math.round(burnRateExpense / elapsedDays);

  const categoryBreakdown = Array.from(spentByCategory.entries())
    .map(([category, amount]) => ({
      category,
      amount,
      percentage:
        totalExpense > 0
          ? Math.round((amount * 1000) / totalExpense) / 10
          : 0,
    }))
    .sort((a, b) => b.amount - a.amount);

  const budgets: DashboardBudgetItem[] = (budgetsRes.data ?? []).map((b) => {
    const category = normalizeExpenseCategory(String(b.category));
    const monthlyLimit = Number(b.monthly_limit ?? 0);
    const spent = spentByCategory.get(category) ?? 0;
    const metrics = computeBudgetStatus(spent, monthlyLimit);
    return {
      id: String(b.id),
      category,
      monthlyLimit,
      spent,
      remaining: metrics.remaining,
      percentage: metrics.percentage,
      status: metrics.status,
    };
  });

  let totalReceivable = 0;
  let totalPayable = 0;
  if (Array.isArray(debtsRes.data)) {
    for (const d of debtsRes.data as Array<{
      direction?: string;
      total_amount?: number;
      paid_amount?: number;
    }>) {
      const remaining = Math.max(
        0,
        Number(d.total_amount ?? 0) - Number(d.paid_amount ?? 0)
      );
      if (d.direction === 'receivable') {
        totalReceivable += remaining;
      } else if (d.direction === 'payable') {
        totalPayable += remaining;
      }
    }
  }

  return {
    month,
    wallets,
    totalBalance,
    netWorth: {
      liquidBalance: totalBalance,
      totalReceivable,
      totalPayable,
      netWorth: totalBalance + totalReceivable - totalPayable,
    },
    cashflow: {
      totalIncome,
      totalExpense,
      netCashflow: totalIncome - totalExpense,
    },
    comparison: {
      previousMonth,
      previousMonthExpense,
      expenseChangePercent,
    },
    dailyBurnRate,
    categoryBreakdown,
    budgets,
  };
}

export async function upsertCategoryBudget(
  supabase: SupabaseClient,
  userId: string,
  category: ExpenseCategory,
  monthlyLimit: number
): Promise<{
  id: string;
  category: ExpenseCategory;
  monthlyLimit: number;
}> {
  const { data, error } = await supabase
    .from('category_budgets')
    .upsert(
      {
        user_id: userId,
        category,
        monthly_limit: monthlyLimit,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id,category' }
    )
    .select('id, category, monthly_limit')
    .single();

  if (error || !data) {
    throw new Error(`Supabase upsertCategoryBudget failed: ${error?.code ?? 'ERR'}`);
  }

  return {
    id: String(data.id),
    category: normalizeExpenseCategory(String(data.category)),
    monthlyLimit: Number(data.monthly_limit),
  };
}

export async function deleteCategoryBudget(
  supabase: SupabaseClient,
  userId: string,
  budgetId: string
): Promise<{ deleted: boolean }> {
  const { data, error } = await supabase
    .from('category_budgets')
    .delete()
    .eq('id', budgetId)
    .eq('user_id', userId)
    .select('id');

  if (error) {
    throw new Error(`Supabase deleteCategoryBudget failed: ${error.code ?? 'ERR'}`);
  }

  return { deleted: Array.isArray(data) && data.length > 0 };
}
