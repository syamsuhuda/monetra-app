import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizeExpenseCategory } from '../constants/categories';
import {
  formatWibDateAndTime,
  getCurrentWibDate,
  getCurrentWibMonth,
  getWibDayRange,
  getWibMonthRange,
} from '../utils/wibDate';

export type DashboardTrendMode = '6m' | '7d';
export type BudgetAlertStatus = 'safe' | 'warning' | 'over';

export interface DashboardAnalyticsWalletRow {
  id: string;
  name: string;
  current_balance: number;
}

export interface DashboardAnalyticsTransactionRow {
  type: string;
  amount: number;
  transaction_date: string;
  category_id?: string | null;
  categories?:
    | { id?: string | null; name?: string | null }
    | Array<{ id?: string | null; name?: string | null }>
    | null;
}

export interface DashboardAnalyticsBudgetRow {
  id: string;
  category: string;
  monthly_limit: number;
}

export interface DashboardAnalyticsDebtRow {
  direction: string;
  total_amount: number;
  paid_amount: number;
  due_date?: string | null;
  status?: string;
}

export interface DashboardActiveDebtSummary {
  totalOwedByMe: number;
  totalOwedToMe: number;
  activeCount: number;
  nearestDueDate: string | null;
}

export interface DashboardTopBudgetAlert {
  id: string;
  categoryName: string;
  spent: number;
  limit: number;
  usagePercent: number;
  status: BudgetAlertStatus;
}

export interface DashboardAnalyticsKpis {
  totalBalance: number;
  monthlyIncome: number;
  monthlyExpense: number;
  netCashflow: number;
  savingsRatePercent: number | null;
  expenseMomDeltaPercent: number | null;
  incomeMomDeltaPercent: number | null;
  previousMonth: string;
  previousMonthExpense: number;
  previousMonthIncome: number;
  dailyBurnRate: number;
  projectedMonthlyExpense: number | null;
  isCurrentMonth: boolean;
  isEarlyMonthProjection: boolean;
  elapsedDays: number;
  totalDaysInMonth: number;
  activeDebtSummary: DashboardActiveDebtSummary;
  topBudgetAlerts: DashboardTopBudgetAlert[];
}

export interface DashboardCashflowTrendPoint {
  label: string;
  monthKey?: string;
  dateKey?: string;
  income: number;
  expense: number;
  net: number;
}

export interface DashboardExpenseCategoryItem {
  categoryId: string;
  categoryName: string;
  amount: number;
  percent: number;
  transactionCount: number;
}

export interface DashboardWalletBalanceItem {
  walletId: string;
  walletName: string;
  balance: number;
  percent: number;
}

export interface DashboardAnalyticsResponse {
  month: string;
  trendMode: DashboardTrendMode;
  kpis: DashboardAnalyticsKpis;
  cashflowTrend: DashboardCashflowTrendPoint[];
  expenseByCategory: {
    totalExpense: number;
    items: DashboardExpenseCategoryItem[];
  };
  balanceByWallet: {
    totalPositiveBalance: number;
    items: DashboardWalletBalanceItem[];
  };
}

const MONTH_SHORT_ID = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'Mei',
  'Jun',
  'Jul',
  'Agu',
  'Sep',
  'Okt',
  'Nov',
  'Des',
] as const;

const DAY_SHORT_ID = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'] as const;

function round1(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10) / 10;
}

function shiftWibMonth(month: string, delta: number): string {
  const [yStr, mStr] = month.split('-');
  const y = Number.parseInt(yStr, 10);
  const m = Number.parseInt(mStr, 10) - 1;
  const d = new Date(Date.UTC(y, m + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function getTotalDaysInMonth(month: string): number {
  const [yStr, mStr] = month.split('-');
  const y = Number.parseInt(yStr, 10);
  const m = Number.parseInt(mStr, 10);
  return Math.max(new Date(Date.UTC(y, m, 0)).getUTCDate(), 1);
}

function formatMonthLabelShort(month: string): string {
  const [, mStr] = month.split('-');
  const idx = Number.parseInt(mStr, 10) - 1;
  return MONTH_SHORT_ID[idx] ?? mStr;
}

function shiftYmdDate(ymd: string, deltaDays: number): string {
  const [yStr, mStr, dStr] = ymd.split('-');
  const d = new Date(
    Date.UTC(
      Number.parseInt(yStr, 10),
      Number.parseInt(mStr, 10) - 1,
      Number.parseInt(dStr, 10) + deltaDays
    )
  );
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
    d.getUTCDate()
  ).padStart(2, '0')}`;
}

function formatDayLabelShort(ymd: string): string {
  const [yStr, mStr, dStr] = ymd.split('-');
  const y = Number.parseInt(yStr, 10);
  const mIdx = Number.parseInt(mStr, 10) - 1;
  const day = Number.parseInt(dStr, 10);
  const utcDate = new Date(Date.UTC(y, mIdx, day));
  const dow = DAY_SHORT_ID[utcDate.getUTCDay()] ?? '';
  const mon = MONTH_SHORT_ID[mIdx] ?? mStr;
  return `${dow}, ${day} ${mon}`;
}

function resolve7DayAnchorYmd(month: string, now: Date): string {
  const currentWibMonth = getCurrentWibMonth(now);
  if (month === currentWibMonth) {
    return getCurrentWibDate(now);
  }
  const totalDays = getTotalDaysInMonth(month);
  return `${month}-${String(totalDays).padStart(2, '0')}`;
}

/**
 * Pure, deterministic aggregation for Monetra Dashboard Analytics (WIB timezone).
 * - Strictly excludes `transfer` transactions from income, expense, trends, and category breakdown.
 * - Guards against division-by-zero (`NaN` / `Infinity`).
 * - Always emits 6 chronological month slots (`6m`) or 7 chronological WIB day slots (`7d`).
 */
export function computeDashboardAnalytics(params: {
  month: string;
  trendMode: DashboardTrendMode;
  wallets: DashboardAnalyticsWalletRow[];
  transactions: DashboardAnalyticsTransactionRow[];
  budgets: DashboardAnalyticsBudgetRow[];
  debts: DashboardAnalyticsDebtRow[];
  now?: Date;
}): DashboardAnalyticsResponse {
  const { month, trendMode, wallets, transactions, budgets, debts } = params;
  const now = params.now ?? new Date();

  // Validate selected month (throws if invalid YYYY-MM)
  getWibMonthRange(month);

  const currentWibMonth = getCurrentWibMonth(now);
  const todayWibYmd = getCurrentWibDate(now);
  const isCurrentMonth = month === currentWibMonth;
  const totalDaysInMonth = getTotalDaysInMonth(month);
  const elapsedDays = isCurrentMonth
    ? Math.min(
        totalDaysInMonth,
        Math.max(1, Number.parseInt(todayWibYmd.slice(8, 10), 10))
      )
    : totalDaysInMonth;
  const isEarlyMonthProjection = isCurrentMonth && elapsedDays <= 5;

  const previousMonth = shiftWibMonth(month, -1);

  // Build chronological trend buckets
  const sixMonthKeys: string[] = [];
  for (let i = 5; i >= 0; i--) {
    sixMonthKeys.push(shiftWibMonth(month, -i));
  }
  const monthBuckets = new Map<string, { income: number; expense: number }>();
  for (const key of sixMonthKeys) {
    monthBuckets.set(key, { income: 0, expense: 0 });
  }

  const anchor7dYmd = resolve7DayAnchorYmd(month, now);
  const sevenDayKeys: string[] = [];
  for (let i = 6; i >= 0; i--) {
    sevenDayKeys.push(shiftYmdDate(anchor7dYmd, -i));
  }
  const dayBuckets = new Map<string, { income: number; expense: number }>();
  for (const key of sevenDayKeys) {
    dayBuckets.set(key, { income: 0, expense: 0 });
  }

  let monthlyIncome = 0;
  let monthlyExpense = 0;
  let burnRateExpense = 0;
  let previousMonthIncome = 0;
  let previousMonthExpense = 0;

  const expenseCategoryAgg = new Map<
    string,
    { categoryId: string; categoryName: string; amount: number; count: number }
  >();

  for (const tx of transactions) {
    // Accounting invariant: transfers NEVER count as income or expense
    if (tx.type !== 'income' && tx.type !== 'expense') continue;

    const amount = Number(tx.amount ?? 0);
    if (!Number.isFinite(amount) || amount <= 0) continue;

    const { date: txYmd } = formatWibDateAndTime(tx.transaction_date);
    if (!txYmd || txYmd.length < 10) continue;
    const txMonth = txYmd.slice(0, 7);

    // Monthly KPIs & category breakdown for selected month
    if (txMonth === month) {
      if (tx.type === 'income') {
        monthlyIncome += amount;
      } else {
        monthlyExpense += amount;
        if (!isCurrentMonth || txYmd <= todayWibYmd) {
          burnRateExpense += amount;
        }
        const catObj = Array.isArray(tx.categories)
          ? tx.categories[0]
          : tx.categories;
        const canonicalName = normalizeExpenseCategory(catObj?.name ?? undefined);
        const existing = expenseCategoryAgg.get(canonicalName);
        if (existing) {
          existing.amount += amount;
          existing.count += 1;
        } else {
          const categoryId =
            (catObj?.id && String(catObj.id)) ||
            (tx.category_id && String(tx.category_id)) ||
            canonicalName.toLowerCase();
          expenseCategoryAgg.set(canonicalName, {
            categoryId,
            categoryName: canonicalName,
            amount,
            count: 1,
          });
        }
      }
    }

    // Previous month totals for MoM delta
    if (txMonth === previousMonth) {
      if (tx.type === 'income') {
        previousMonthIncome += amount;
      } else {
        previousMonthExpense += amount;
      }
    }

    // 6m monthly trend bucket
    const mBucket = monthBuckets.get(txMonth);
    if (mBucket) {
      if (tx.type === 'income') {
        mBucket.income += amount;
      } else {
        mBucket.expense += amount;
      }
    }

    // 7d daily trend bucket
    const dBucket = dayBuckets.get(txYmd);
    if (dBucket) {
      if (tx.type === 'income') {
        dBucket.income += amount;
      } else {
        dBucket.expense += amount;
      }
    }
  }

  const netCashflow = monthlyIncome - monthlyExpense;
  const savingsRatePercent =
    monthlyIncome > 0
      ? round1(((monthlyIncome - monthlyExpense) / monthlyIncome) * 100)
      : null;

  const expenseMomDeltaPercent =
    previousMonthExpense > 0
      ? round1(
          ((monthlyExpense - previousMonthExpense) / previousMonthExpense) * 100
        )
      : null;

  const incomeMomDeltaPercent =
    previousMonthIncome > 0
      ? round1(
          ((monthlyIncome - previousMonthIncome) / previousMonthIncome) * 100
        )
      : null;

  const dailyBurnRate = Math.round(burnRateExpense / elapsedDays);
  const projectedMonthlyExpense = isCurrentMonth
    ? Math.round(dailyBurnRate * totalDaysInMonth)
    : null;

  // Wallets & balance distribution
  const normalizedWallets = wallets.map((w) => ({
    walletId: String(w.id),
    walletName: String(w.name),
    balance: Number(w.current_balance ?? 0),
  }));
  const totalBalance = normalizedWallets.reduce((sum, w) => sum + w.balance, 0);
  const totalPositiveBalance = normalizedWallets.reduce(
    (sum, w) => sum + Math.max(0, w.balance),
    0
  );

  const balanceByWalletItems: DashboardWalletBalanceItem[] = normalizedWallets
    .filter((w) => w.balance > 0)
    .sort((a, b) => b.balance - a.balance)
    .map((w) => ({
      walletId: w.walletId,
      walletName: w.walletName,
      balance: w.balance,
      percent:
        totalPositiveBalance > 0
          ? round1((w.balance / totalPositiveBalance) * 100)
          : 0,
    }));

  // Active debts summary
  let totalOwedByMe = 0;
  let totalOwedToMe = 0;
  let activeCount = 0;
  let nearestDueDate: string | null = null;

  for (const debt of debts) {
    if (debt.status === 'paid') continue;
    const remaining = Math.max(
      0,
      Number(debt.total_amount ?? 0) - Number(debt.paid_amount ?? 0)
    );
    if (remaining <= 0) continue;

    activeCount += 1;
    if (debt.direction === 'payable') {
      totalOwedByMe += remaining;
    } else if (debt.direction === 'receivable') {
      totalOwedToMe += remaining;
    }

    const due = debt.due_date?.trim() || null;
    if (due && (!nearestDueDate || due < nearestDueDate)) {
      nearestDueDate = due;
    }
  }

  // Top 3 budget alerts sorted by highest usagePercent
  const topBudgetAlerts: DashboardTopBudgetAlert[] = budgets
    .map((b) => {
      const categoryName = normalizeExpenseCategory(String(b.category));
      const limit = Math.max(0, Number(b.monthly_limit ?? 0));
      const spent = expenseCategoryAgg.get(categoryName)?.amount ?? 0;
      const usagePercent = limit > 0 ? round1((spent / limit) * 100) : 0;
      const status: BudgetAlertStatus =
        usagePercent >= 100
          ? 'over'
          : usagePercent >= 80
            ? 'warning'
            : 'safe';
      return {
        id: String(b.id),
        categoryName,
        spent,
        limit,
        usagePercent,
        status,
      };
    })
    .sort((a, b) => b.usagePercent - a.usagePercent || b.spent - a.spent)
    .slice(0, 3);

  // Cashflow trend points
  const cashflowTrend: DashboardCashflowTrendPoint[] =
    trendMode === '7d'
      ? sevenDayKeys.map((dateKey) => {
          const b = dayBuckets.get(dateKey) ?? { income: 0, expense: 0 };
          return {
            label: formatDayLabelShort(dateKey),
            dateKey,
            income: b.income,
            expense: b.expense,
            net: b.income - b.expense,
          };
        })
      : sixMonthKeys.map((monthKey) => {
          const b = monthBuckets.get(monthKey) ?? { income: 0, expense: 0 };
          return {
            label: formatMonthLabelShort(monthKey),
            monthKey,
            income: b.income,
            expense: b.expense,
            net: b.income - b.expense,
          };
        });

  // Expense by category sorted descending
  const expenseByCategoryItems: DashboardExpenseCategoryItem[] = Array.from(
    expenseCategoryAgg.values()
  )
    .sort((a, b) => b.amount - a.amount)
    .map((entry) => ({
      categoryId: entry.categoryId,
      categoryName: entry.categoryName,
      amount: entry.amount,
      percent:
        monthlyExpense > 0 ? round1((entry.amount / monthlyExpense) * 100) : 0,
      transactionCount: entry.count,
    }));

  return {
    month,
    trendMode,
    kpis: {
      totalBalance,
      monthlyIncome,
      monthlyExpense,
      netCashflow,
      savingsRatePercent,
      expenseMomDeltaPercent,
      incomeMomDeltaPercent,
      previousMonth,
      previousMonthExpense,
      previousMonthIncome,
      dailyBurnRate,
      projectedMonthlyExpense,
      isCurrentMonth,
      isEarlyMonthProjection,
      elapsedDays,
      totalDaysInMonth,
      activeDebtSummary: {
        totalOwedByMe,
        totalOwedToMe,
        activeCount,
        nearestDueDate,
      },
      topBudgetAlerts,
    },
    cashflowTrend,
    expenseByCategory: {
      totalExpense: monthlyExpense,
      items: expenseByCategoryItems,
    },
    balanceByWallet: {
      totalPositiveBalance,
      items: balanceByWalletItems,
    },
  };
}

async function fetchAllPaginatedRows<T>(
  buildQuery: () => unknown,
  maxRows: number = 15000
): Promise<{
  data: T[];
  error: { code?: string; message?: string; details?: string; hint?: string } | null;
}> {
  const BATCH_SIZE = 1000;
  const applyDeterministicOrder = (q: unknown) => {
    const candidate = q as { order?: (col: string, opts?: { ascending?: boolean }) => unknown };
    return typeof candidate?.order === 'function'
      ? candidate.order('id', { ascending: true })
      : q;
  };
  const firstQuery = applyDeterministicOrder(buildQuery()) as {
    range?: (
      from: number,
      to: number
    ) => Promise<{
      data: T[] | null;
      error: { code?: string; message?: string; details?: string; hint?: string } | null;
    }>;
  } & PromiseLike<{
    data: T[] | null;
    error: { code?: string; message?: string; details?: string; hint?: string } | null;
  }>;

  if (typeof firstQuery.range !== 'function') {
    const singleRes = await firstQuery;
    return { data: singleRes.data ?? [], error: singleRes.error };
  }

  const all: T[] = [];
  let offset = 0;

  while (all.length < maxRows) {
    const batchLimit = Math.min(BATCH_SIZE, maxRows - all.length);
    const q = (offset === 0 ? firstQuery : applyDeterministicOrder(buildQuery())) as {
      range: (
        from: number,
        to: number
      ) => Promise<{
        data: T[] | null;
        error: { code?: string; message?: string; details?: string; hint?: string } | null;
      }>;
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

export async function getDashboardAnalytics(
  supabase: SupabaseClient,
  userId: string,
  options?: {
    month?: string;
    trendMode?: DashboardTrendMode;
    now?: Date;
  }
): Promise<DashboardAnalyticsResponse> {
  const now = options?.now ?? new Date();
  const month = options?.month?.trim() || getCurrentWibMonth(now);
  const trendMode: DashboardTrendMode =
    options?.trendMode === '7d' ? '7d' : '6m';

  const selectedRange = getWibMonthRange(month);
  const earliestSixMonth = shiftWibMonth(month, -5);
  const earliestSixMonthRange = getWibMonthRange(earliestSixMonth);

  const anchor7dYmd = resolve7DayAnchorYmd(month, now);
  const earliest7dYmd = shiftYmdDate(anchor7dYmd, -6);
  const earliest7dRange = getWibDayRange(earliest7dYmd);

  const queryStartIso =
    Date.parse(earliest7dRange.startIso) <
    Date.parse(earliestSixMonthRange.startIso)
      ? earliest7dRange.startIso
      : earliestSixMonthRange.startIso;

  const [walletsRes, txRes, budgetsRes, debtsRes] = await Promise.all([
    supabase
      .from('wallets')
      .select('id, name, current_balance')
      .eq('user_id', userId)
      .eq('is_archived', false)
      .order('created_at', { ascending: true }),
    fetchAllPaginatedRows<DashboardAnalyticsTransactionRow>(() =>
      supabase
        .from('transactions')
        .select('type, amount, transaction_date, category_id, categories(id, name)')
        .eq('user_id', userId)
        .in('type', ['income', 'expense'])
        .is('deleted_at', null)
        .gte('transaction_date', queryStartIso)
        .lt('transaction_date', selectedRange.endExclusiveIso)
    ),
    supabase
      .from('category_budgets')
      .select('id, category, monthly_limit')
      .eq('user_id', userId)
      .order('category', { ascending: true }),
    supabase
      .from('debts')
      .select('direction, total_amount, paid_amount, due_date, status')
      .eq('user_id', userId)
      .in('status', ['unpaid', 'partial']),
  ]);

  if (walletsRes.error) {
    throw new Error(
      `Supabase dashboard analytics wallets failed: ${walletsRes.error.code ?? 'ERR'}`
    );
  }
  if (txRes.error) {
    throw new Error(
      `Supabase dashboard analytics transactions failed: ${txRes.error.code ?? 'ERR'}`
    );
  }
  if (budgetsRes.error) {
    throw new Error(
      `Supabase dashboard analytics budgets failed: ${budgetsRes.error.code ?? 'ERR'}`
    );
  }
  if (debtsRes.error) {
    console.error('[supabase] dashboard analytics debts failed:', {
      code: debtsRes.error.code,
      message: debtsRes.error.message,
    });
    throw new Error(
      `Supabase dashboard analytics debts failed: ${debtsRes.error.code ?? 'ERR'}`
    );
  }

  return computeDashboardAnalytics({
    month,
    trendMode,
    wallets: (walletsRes.data ?? []) as DashboardAnalyticsWalletRow[],
    transactions: txRes.data ?? [],
    budgets: (budgetsRes.data ?? []) as DashboardAnalyticsBudgetRow[],
    debts: (debtsRes.data ?? []) as DashboardAnalyticsDebtRow[],
    now,
  });
}
