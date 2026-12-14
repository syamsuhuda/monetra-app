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
export type SafeToSpendBasis = 'hybrid_budget' | 'operational_balance';
export type EmergencyFundBaselineSource =
  | 'historical_avg'
  | 'monthly_budget'
  | 'current_month'
  | 'none';

export interface DashboardAnalyticsWalletRow {
  id: string;
  name: string;
  current_balance: number;
  is_emergency_fund?: boolean;
  is_archived?: boolean;
}

export interface DashboardAnalyticsRecurringBillRow {
  amount: number;
  next_due_date: string;
  is_active?: boolean;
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

export interface DashboardSafeToSpendSummary {
  isCurrentMonth: boolean;
  todayWib: string;
  remainingDaysInMonth: number;
  basis: SafeToSpendBasis;
  operationalBalance: number;
  emergencyFundBalance: number;
  totalMonthlyBudget: number;
  currentMonthOrganicExpense: number;
  remainingBudget: number | null;
  committedBillsRemaining: number;
  committedBillsCount: number;
  availableFreePool: number;
  safeToSpendPerDay: number | null;
  isOverCommitted: boolean;
}

export interface DashboardEmergencyFundSummary {
  emergencyFundBalance: number;
  emergencyWalletCount: number;
  emergencyWalletNames: string[];
  targetMonths: number;
  monthlyExpenseBaseline: number;
  baselineSource: EmergencyFundBaselineSource;
  baselineMonthsCount: number;
  runwayMonths: number | null;
  targetAmount: number;
  shortfallAmount: number;
  progressPercent: number;
}

export interface DashboardAnalyticsResponse {
  month: string;
  trendMode: DashboardTrendMode;
  kpis: DashboardAnalyticsKpis;
  safeToSpend: DashboardSafeToSpendSummary;
  emergencyFund: DashboardEmergencyFundSummary;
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

function roundPercent1(numerator: number, denominator: number): number {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return 0;
  }
  return Math.round((numerator * 1000) / denominator) / 10;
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

function clampEmergencyTargetMonths(raw: number | undefined | null): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 6;
  const rounded = Math.round(raw);
  if (rounded < 1) return 1;
  if (rounded > 60) return 60;
  return rounded;
}

function sumCurrentMonthOrganicExpenseStrict(
  transactions: DashboardAnalyticsTransactionRow[],
  currentWibMonth: string
): number {
  const currentRange = getWibMonthRange(currentWibMonth);
  const startMs = Date.parse(currentRange.startIso);
  const endExclusiveMs = Date.parse(currentRange.endExclusiveIso);
  let total = 0;

  for (const tx of transactions) {
    if (tx.type !== 'expense') continue;
    const amount = Number(tx.amount ?? 0);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const txMs = Date.parse(tx.transaction_date);
    if (Number.isNaN(txMs)) continue;
    if (txMs >= startMs && txMs < endExclusiveMs) {
      total += Math.round(amount);
    }
  }
  return total;
}

/**
 * Pure, zero-tolerance Daily Safe-to-Spend calculator (WIB calendar).
 * - Excludes archived wallets (`is_archived === true`).
 * - Separates operational wallets (`is_emergency_fund !== true`) from emergency fund wallets.
 * - Counts only active recurring bills with `next_due_date <= endOfCurrentMonthWIB`.
 * - Uses strict `[currentMonthStart, currentMonthEndExclusive)` organic expense.
 * - Returns `safeToSpendPerDay: null` and `remainingDaysInMonth: 0` when viewing non-current month.
 */
export function computeSafeToSpend(params: {
  selectedMonth: string;
  wallets: DashboardAnalyticsWalletRow[];
  transactions: DashboardAnalyticsTransactionRow[];
  budgets: DashboardAnalyticsBudgetRow[];
  recurringBills?: DashboardAnalyticsRecurringBillRow[];
  now?: Date;
}): DashboardSafeToSpendSummary {
  const now = params.now ?? new Date();
  const currentWibMonth = getCurrentWibMonth(now);
  const todayWib = getCurrentWibDate(now);
  const isCurrentMonth = params.selectedMonth === currentWibMonth;

  const daysInCurrentMonth = getTotalDaysInMonth(currentWibMonth);
  const currentDayWib = Math.min(
    daysInCurrentMonth,
    Math.max(1, Number.parseInt(todayWib.slice(8, 10), 10))
  );
  const remainingDaysInMonth = isCurrentMonth
    ? Math.max(1, daysInCurrentMonth - currentDayWib + 1)
    : 0;
  const endOfCurrentMonthWib = `${currentWibMonth}-${String(daysInCurrentMonth).padStart(2, '0')}`;

  // Exclude archived wallets strictly
  const activeWallets = params.wallets.filter((w) => w.is_archived !== true);
  let operationalBalance = 0;
  let emergencyFundBalance = 0;
  for (const w of activeWallets) {
    const bal = Math.round(Number(w.current_balance ?? 0));
    if (!Number.isFinite(bal)) continue;
    if (w.is_emergency_fund === true) {
      emergencyFundBalance += bal;
    } else {
      operationalBalance += bal;
    }
  }

  let totalMonthlyBudget = 0;
  for (const b of params.budgets) {
    const limit = Math.round(Number(b.monthly_limit ?? 0));
    if (Number.isFinite(limit) && limit > 0) {
      totalMonthlyBudget += limit;
    }
  }

  const currentMonthOrganicExpense = sumCurrentMonthOrganicExpenseStrict(
    params.transactions,
    currentWibMonth
  );

  let committedBillsRemaining = 0;
  let committedBillsCount = 0;
  for (const bill of params.recurringBills ?? []) {
    if (bill.is_active === false) continue;
    const amt = Math.round(Number(bill.amount ?? 0));
    if (!Number.isFinite(amt) || amt <= 0) continue;
    const dueDate = typeof bill.next_due_date === 'string' ? bill.next_due_date.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) continue;
    if (dueDate <= endOfCurrentMonthWib) {
      committedBillsRemaining += amt;
      committedBillsCount += 1;
    }
  }

  const basis: SafeToSpendBasis =
    totalMonthlyBudget > 0 ? 'hybrid_budget' : 'operational_balance';
  const remainingBudget =
    basis === 'hybrid_budget'
      ? Math.max(0, totalMonthlyBudget - currentMonthOrganicExpense)
      : null;

  const baseBeforeBills =
    basis === 'hybrid_budget'
      ? Math.min(remainingBudget ?? 0, operationalBalance)
      : operationalBalance;

  const isOverCommitted = baseBeforeBills < committedBillsRemaining;
  const availableFreePool = Math.max(0, baseBeforeBills - committedBillsRemaining);
  const safeToSpendPerDay = isCurrentMonth
    ? Math.floor(availableFreePool / remainingDaysInMonth)
    : null;

  return {
    isCurrentMonth,
    todayWib,
    remainingDaysInMonth,
    basis,
    operationalBalance,
    emergencyFundBalance,
    totalMonthlyBudget,
    currentMonthOrganicExpense,
    remainingBudget,
    committedBillsRemaining,
    committedBillsCount,
    availableFreePool,
    safeToSpendPerDay,
    isOverCommitted,
  };
}

/**
 * Pure, zero-tolerance Emergency Fund & Financial Runway calculator (WIB calendar).
 * - Excludes archived wallets (`is_archived === true`).
 * - Computes historical average across up to 6 completed calendar months BEFORE `currentMonthWIB`
 *   (strictly excluding the unfinished current month to prevent early-month bias).
 * - Falls back cleanly: historical_avg -> monthly_budget -> current_month -> none (never Infinity/NaN).
 * - Floors runway to 1 decimal conservatively (`5.99 -> 5.9`).
 */
export function computeEmergencyFundRunway(params: {
  wallets: DashboardAnalyticsWalletRow[];
  transactions: DashboardAnalyticsTransactionRow[];
  budgets: DashboardAnalyticsBudgetRow[];
  targetMonths?: number | null;
  now?: Date;
}): DashboardEmergencyFundSummary {
  const now = params.now ?? new Date();
  const currentWibMonth = getCurrentWibMonth(now);
  const targetMonths = clampEmergencyTargetMonths(params.targetMonths);

  // Exclude archived wallets strictly
  const activeEmergencyWallets = params.wallets.filter(
    (w) => w.is_archived !== true && w.is_emergency_fund === true
  );
  const emergencyFundBalance = activeEmergencyWallets.reduce((sum, w) => {
    const bal = Math.round(Number(w.current_balance ?? 0));
    return Number.isFinite(bal) ? sum + bal : sum;
  }, 0);
  const emergencyWalletCount = activeEmergencyWallets.length;
  const emergencyWalletNames = activeEmergencyWallets.map((w) => String(w.name));

  // Build exact 6 completed calendar months strictly BEFORE currentWibMonth
  const completedMonthKeys = new Set<string>();
  for (let i = 1; i <= 6; i++) {
    completedMonthKeys.add(shiftWibMonth(currentWibMonth, -i));
  }
  const historicalExpenseByMonth = new Map<string, number>();

  for (const tx of params.transactions) {
    if (tx.type !== 'expense') continue;
    const amount = Number(tx.amount ?? 0);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const { date: txYmd } = formatWibDateAndTime(tx.transaction_date);
    if (!txYmd || txYmd.length < 10) continue;
    const txMonth = txYmd.slice(0, 7);
    if (completedMonthKeys.has(txMonth)) {
      historicalExpenseByMonth.set(
        txMonth,
        (historicalExpenseByMonth.get(txMonth) ?? 0) + Math.round(amount)
      );
    }
  }

  const completedMonthsWithExpense = Array.from(historicalExpenseByMonth.values()).filter(
    (exp) => exp > 0
  );

  let totalMonthlyBudget = 0;
  for (const b of params.budgets) {
    const limit = Math.round(Number(b.monthly_limit ?? 0));
    if (Number.isFinite(limit) && limit > 0) {
      totalMonthlyBudget += limit;
    }
  }

  const currentMonthOrganicExpense = sumCurrentMonthOrganicExpenseStrict(
    params.transactions,
    currentWibMonth
  );

  let baselineSource: EmergencyFundBaselineSource = 'none';
  let baselineMonthsCount = 0;
  let monthlyExpenseBaseline = 0;

  if (completedMonthsWithExpense.length >= 1) {
    baselineSource = 'historical_avg';
    baselineMonthsCount = completedMonthsWithExpense.length;
    const totalHistorical = completedMonthsWithExpense.reduce((sum, v) => sum + v, 0);
    monthlyExpenseBaseline = Math.round(totalHistorical / completedMonthsWithExpense.length);
  } else if (totalMonthlyBudget > 0) {
    baselineSource = 'monthly_budget';
    monthlyExpenseBaseline = totalMonthlyBudget;
  } else if (currentMonthOrganicExpense > 0) {
    baselineSource = 'current_month';
    monthlyExpenseBaseline = currentMonthOrganicExpense;
  }

  if (monthlyExpenseBaseline <= 0) {
    return {
      emergencyFundBalance,
      emergencyWalletCount,
      emergencyWalletNames,
      targetMonths,
      monthlyExpenseBaseline: 0,
      baselineSource: 'none',
      baselineMonthsCount: 0,
      runwayMonths: null,
      targetAmount: 0,
      shortfallAmount: 0,
      progressPercent: 0,
    };
  }

  const safeEfBalance = Math.max(0, emergencyFundBalance);
  const runwayMonths = Math.floor((safeEfBalance * 10) / monthlyExpenseBaseline) / 10;
  const targetAmount = monthlyExpenseBaseline * targetMonths;
  const shortfallAmount = Math.max(0, targetAmount - safeEfBalance);
  const progressPercent =
    targetAmount > 0
      ? Math.min(100, Math.floor((safeEfBalance * 100) / targetAmount))
      : 0;

  return {
    emergencyFundBalance,
    emergencyWalletCount,
    emergencyWalletNames,
    targetMonths,
    monthlyExpenseBaseline,
    baselineSource,
    baselineMonthsCount,
    runwayMonths,
    targetAmount,
    shortfallAmount,
    progressPercent,
  };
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
  recurringBills?: DashboardAnalyticsRecurringBillRow[];
  emergencyFundTargetMonths?: number | null;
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
      ? roundPercent1(monthlyIncome - monthlyExpense, monthlyIncome)
      : null;

  const expenseMomDeltaPercent =
    previousMonthExpense > 0
      ? roundPercent1(monthlyExpense - previousMonthExpense, previousMonthExpense)
      : null;

  const incomeMomDeltaPercent =
    previousMonthIncome > 0
      ? roundPercent1(monthlyIncome - previousMonthIncome, previousMonthIncome)
      : null;

  const dailyBurnRate = Math.round(burnRateExpense / elapsedDays);
  const projectedMonthlyExpense = isCurrentMonth
    ? Math.round(dailyBurnRate * totalDaysInMonth)
    : null;

  // Wallets & balance distribution (strictly active wallets)
  const activeWallets = wallets.filter((w) => w.is_archived !== true);
  const normalizedWallets = activeWallets.map((w) => ({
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
          ? roundPercent1(w.balance, totalPositiveBalance)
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
      const usagePercent = limit > 0 ? roundPercent1(spent, limit) : 0;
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
        monthlyExpense > 0 ? roundPercent1(entry.amount, monthlyExpense) : 0,
      transactionCount: entry.count,
    }));

  const safeToSpend = computeSafeToSpend({
    selectedMonth: month,
    wallets,
    transactions,
    budgets,
    recurringBills: params.recurringBills,
    now,
  });

  const emergencyFund = computeEmergencyFundRunway({
    wallets,
    transactions,
    budgets,
    targetMonths: params.emergencyFundTargetMonths,
    now,
  });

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
    safeToSpend,
    emergencyFund,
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
  const currentWibMonth = getCurrentWibMonth(now);
  const month = options?.month?.trim() || currentWibMonth;
  const trendMode: DashboardTrendMode =
    options?.trendMode === '7d' ? '7d' : '6m';

  const selectedRange = getWibMonthRange(month);
  const currentMonthRange = getWibMonthRange(currentWibMonth);
  const earliestSixMonth = shiftWibMonth(month, -5);
  const earliestSixMonthRange = getWibMonthRange(earliestSixMonth);
  const earliestRunwayMonth = shiftWibMonth(currentWibMonth, -6);
  const earliestRunwayRange = getWibMonthRange(earliestRunwayMonth);

  const anchor7dYmd = resolve7DayAnchorYmd(month, now);
  const earliest7dYmd = shiftYmdDate(anchor7dYmd, -6);
  const earliest7dRange = getWibDayRange(earliest7dYmd);

  const selectedWindowStartIso =
    Date.parse(earliest7dRange.startIso) < Date.parse(earliestSixMonthRange.startIso)
      ? earliest7dRange.startIso
      : earliestSixMonthRange.startIso;
  const selectedWindowEndIso = selectedRange.endExclusiveIso;
  const runwayWindowStartIso = earliestRunwayRange.startIso;
  const runwayWindowEndIso = currentMonthRange.endExclusiveIso;

  // AUD-H3: Split 6-month selectedMonth query vs 6-month currentMonth runway query
  // when windows are disjoint (viewing an older/future month) so the 15k row cap never truncates either window.
  const windowsAreDisjoint =
    Date.parse(selectedWindowEndIso) <= Date.parse(runwayWindowStartIso) ||
    Date.parse(runwayWindowEndIso) <= Date.parse(selectedWindowStartIso);

  const queryStartIso =
    Date.parse(selectedWindowStartIso) < Date.parse(runwayWindowStartIso)
      ? selectedWindowStartIso
      : runwayWindowStartIso;

  const queryEndExclusiveIso =
    Date.parse(runwayWindowEndIso) > Date.parse(selectedWindowEndIso)
      ? runwayWindowEndIso
      : selectedWindowEndIso;

  const daysInCurrentMonth = getTotalDaysInMonth(currentWibMonth);
  const endOfCurrentMonthWib = `${currentWibMonth}-${String(daysInCurrentMonth).padStart(2, '0')}`;

  const fetchTxWindow = (startIso: string, endExclusiveIso: string) =>
    fetchAllPaginatedRows<DashboardAnalyticsTransactionRow>(() =>
      supabase
        .from('transactions')
        .select('type, amount, transaction_date, category_id, categories(id, name)')
        .eq('user_id', userId)
        .in('type', ['income', 'expense'])
        .is('deleted_at', null)
        .gte('transaction_date', startIso)
        .lt('transaction_date', endExclusiveIso)
    );

  const [walletsRes, txRes, runwayTxRes, budgetsRes, debtsRes, recurringBillsRes, userPrefRes] =
    await Promise.all([
      supabase
        .from('wallets')
        .select('id, name, current_balance, is_emergency_fund, is_archived')
        .eq('user_id', userId)
        .eq('is_archived', false)
        .order('created_at', { ascending: true }),
      windowsAreDisjoint
        ? fetchTxWindow(selectedWindowStartIso, selectedWindowEndIso)
        : fetchTxWindow(queryStartIso, queryEndExclusiveIso),
      windowsAreDisjoint
        ? fetchTxWindow(runwayWindowStartIso, runwayWindowEndIso)
        : Promise.resolve({ data: [] as DashboardAnalyticsTransactionRow[], error: null }),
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
      supabase
        .from('recurring_bills')
        .select('amount, next_due_date, is_active')
        .eq('user_id', userId)
        .eq('is_active', true)
        .lte('next_due_date', endOfCurrentMonthWib),
      supabase
        .from('users')
        .select('emergency_fund_target_months')
        .eq('id', userId)
        .maybeSingle(),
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
  if (runwayTxRes.error) {
    throw new Error(
      `Supabase dashboard analytics runway transactions failed: ${runwayTxRes.error.code ?? 'ERR'}`
    );
  }
  const combinedTransactions = windowsAreDisjoint
    ? [...(txRes.data ?? []), ...(runwayTxRes.data ?? [])]
    : (txRes.data ?? []);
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

  if (recurringBillsRes.error) {
    console.warn('[supabase] dashboard analytics recurring_bills skipped:', {
      code: recurringBillsRes.error.code,
    });
  }
  if (userPrefRes.error) {
    console.warn('[supabase] dashboard analytics user target months fallback:', {
      code: userPrefRes.error.code,
    });
  }

  const emergencyFundTargetMonths =
    (userPrefRes.data as { emergency_fund_target_months?: number | null } | null)
      ?.emergency_fund_target_months ?? 6;

  return computeDashboardAnalytics({
    month,
    trendMode,
    wallets: (walletsRes.data ?? []) as DashboardAnalyticsWalletRow[],
    transactions: combinedTransactions,
    budgets: (budgetsRes.data ?? []) as DashboardAnalyticsBudgetRow[],
    debts: (debtsRes.data ?? []) as DashboardAnalyticsDebtRow[],
    recurringBills: recurringBillsRes.error
      ? []
      : ((recurringBillsRes.data ?? []) as DashboardAnalyticsRecurringBillRow[]),
    emergencyFundTargetMonths,
    now,
  });
}

export async function updateEmergencyFundTargetMonths(
  supabase: SupabaseClient,
  userId: string,
  targetMonths: number
): Promise<number> {
  if (
    !Number.isInteger(targetMonths) ||
    targetMonths < 1 ||
    targetMonths > 60
  ) {
    throw new Error('Target dana darurat harus bilangan bulat antara 1 sampai 60 bulan.');
  }

  const { data, error } = await supabase
    .from('users')
    .update({ emergency_fund_target_months: targetMonths })
    .eq('id', userId)
    .select('emergency_fund_target_months')
    .single();

  if (error || !data) {
    throw new Error(
      `Supabase update emergency_fund_target_months failed: ${error?.code ?? 'ERR'}`
    );
  }

  return clampEmergencyTargetMonths(
    (data as { emergency_fund_target_months?: number }).emergency_fund_target_months
  );
}
