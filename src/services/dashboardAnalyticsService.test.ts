import { describe, expect, it } from 'vitest';
import {
  type DashboardAnalyticsBudgetRow,
  type DashboardAnalyticsDebtRow,
  type DashboardAnalyticsTransactionRow,
  type DashboardAnalyticsWalletRow,
  computeDashboardAnalytics,
} from './dashboardAnalyticsService';

const WALLETS: DashboardAnalyticsWalletRow[] = [
  { id: 'w-bca', name: 'BCA', current_balance: 4_500_000 },
  { id: 'w-tunai', name: 'Tunai', current_balance: 500_000 },
  { id: 'w-gopay', name: 'GoPay', current_balance: 0 },
];

const BUDGETS: DashboardAnalyticsBudgetRow[] = [
  { id: 'b-1', category: 'Makanan & Minuman', monthly_limit: 1_000_000 },
  { id: 'b-2', category: 'Transportasi', monthly_limit: 500_000 },
  { id: 'b-3', category: 'Belanja & Kebutuhan', monthly_limit: 400_000 },
  { id: 'b-4', category: 'Hiburan & Langganan', monthly_limit: 1_000_000 },
];

const DEBTS: DashboardAnalyticsDebtRow[] = [
  {
    direction: 'payable',
    total_amount: 1_000_000,
    paid_amount: 250_000,
    due_date: '2026-11-28',
    status: 'partial',
  },
  {
    direction: 'receivable',
    total_amount: 600_000,
    paid_amount: 0,
    due_date: '2026-11-26',
    status: 'unpaid',
  },
  {
    direction: 'payable',
    total_amount: 500_000,
    paid_amount: 500_000,
    due_date: '2026-11-20',
    status: 'paid',
  },
];

describe('dashboardAnalyticsService (computeDashboardAnalytics)', () => {
  it('strictly excludes transfer transactions from KPIs, cashflowTrend, and expenseByCategory', () => {
    const now = new Date('2026-11-15T05:00:00.000Z'); // 2026-11-15 12:00 WIB (day 15 of 30)
    const transactions: DashboardAnalyticsTransactionRow[] = [
      {
        type: 'income',
        amount: 5_000_000,
        transaction_date: '2026-11-01T02:00:00.000Z', // 09:00 WIB Nov 1
      },
      {
        type: 'expense',
        amount: 1_200_000,
        transaction_date: '2026-11-10T05:00:00.000Z',
        category_id: 'c-makan',
        categories: { id: 'c-makan', name: 'Makanan & Minuman' },
      },
      {
        type: 'expense',
        amount: 450_000,
        transaction_date: '2026-11-12T05:00:00.000Z',
        category_id: 'c-transport',
        categories: { id: 'c-transport', name: 'Transportasi' },
      },
      // Transfers and Adjustments MUST be excluded everywhere
      {
        type: 'transfer',
        amount: 3_000_000,
        transaction_date: '2026-11-14T05:00:00.000Z',
        category_id: 'c-transfer',
        categories: { id: 'c-transfer', name: 'Transfer' },
      },
      {
        type: 'adjustment',
        amount: 9_999_000,
        transaction_date: '2026-11-14T06:00:00.000Z',
        category_id: 'c-lain',
        categories: { id: 'c-lain', name: 'Lainnya' },
      },
      // Previous month (Oct 2026) data for MoM comparison
      {
        type: 'income',
        amount: 4_000_000,
        transaction_date: '2026-10-01T02:00:00.000Z',
      },
      {
        type: 'expense',
        amount: 2_000_000,
        transaction_date: '2026-10-15T05:00:00.000Z',
        category_id: 'c-makan',
        categories: { id: 'c-makan', name: 'Makanan & Minuman' },
      },
    ];

    const res = computeDashboardAnalytics({
      month: '2026-11',
      trendMode: '6m',
      wallets: WALLETS,
      transactions,
      budgets: BUDGETS,
      debts: DEBTS,
      now,
    });

    // Transfers excluded from KPIs
    expect(res.kpis.totalBalance).toBe(5_000_000);
    expect(res.kpis.monthlyIncome).toBe(5_000_000);
    expect(res.kpis.monthlyExpense).toBe(1_650_000);
    expect(res.kpis.netCashflow).toBe(3_350_000);
    expect(res.kpis.savingsRatePercent).toBe(67);
    expect(res.kpis.expenseMomDeltaPercent).toBe(-17.5);
    expect(res.kpis.incomeMomDeltaPercent).toBe(25);

    // Burn rate & projection for day 15 of 30 (WIB)
    expect(res.kpis.isCurrentMonth).toBe(true);
    expect(res.kpis.isEarlyMonthProjection).toBe(false);
    expect(res.kpis.elapsedDays).toBe(15);
    expect(res.kpis.totalDaysInMonth).toBe(30);
    expect(res.kpis.dailyBurnRate).toBe(110_000);
    expect(res.kpis.projectedMonthlyExpense).toBe(3_300_000);

    // Active debt summary excludes paid debts
    expect(res.kpis.activeDebtSummary).toEqual({
      totalOwedByMe: 750_000,
      totalOwedToMe: 600_000,
      activeCount: 2,
      nearestDueDate: '2026-11-26',
    });

    // Top 3 budget alerts sorted by usagePercent DESC
    expect(res.kpis.topBudgetAlerts).toHaveLength(3);
    expect(res.kpis.topBudgetAlerts[0]).toMatchObject({
      categoryName: 'Makanan & Minuman',
      spent: 1_200_000,
      limit: 1_000_000,
      usagePercent: 120,
      status: 'over',
    });
    expect(res.kpis.topBudgetAlerts[1]).toMatchObject({
      categoryName: 'Transportasi',
      spent: 450_000,
      limit: 500_000,
      usagePercent: 90,
      status: 'warning',
    });

    // Category breakdown sorted descending, no transfer category
    expect(res.expenseByCategory.totalExpense).toBe(1_650_000);
    expect(res.expenseByCategory.items).toEqual([
      {
        categoryId: 'c-makan',
        categoryName: 'Makanan & Minuman',
        amount: 1_200_000,
        percent: 72.7,
        transactionCount: 1,
      },
      {
        categoryId: 'c-transport',
        categoryName: 'Transportasi',
        amount: 450_000,
        percent: 27.3,
        transactionCount: 1,
      },
    ]);

    // Wallet distribution only includes positive balances
    expect(res.balanceByWallet.totalPositiveBalance).toBe(5_000_000);
    expect(res.balanceByWallet.items).toEqual([
      { walletId: 'w-bca', walletName: 'BCA', balance: 4_500_000, percent: 90 },
      { walletId: 'w-tunai', walletName: 'Tunai', balance: 500_000, percent: 10 },
    ]);
  });

  it('handles zero-division edge cases safely (savingsRatePercent=null, momDeltaPercent=null) and sets projectedMonthlyExpense=null for past months', () => {
    const now = new Date('2026-11-20T05:00:00.000Z');
    const res = computeDashboardAnalytics({
      month: '2026-09', // Past month (30 days)
      trendMode: '6m',
      wallets: WALLETS,
      transactions: [
        {
          type: 'expense',
          amount: 900_000,
          transaction_date: '2026-09-10T10:00:00.000Z',
          categories: { id: 'c-makan', name: 'Makanan & Minuman' },
        },
      ],
      budgets: [],
      debts: [],
      now,
    });

    expect(res.kpis.monthlyIncome).toBe(0);
    expect(res.kpis.monthlyExpense).toBe(900_000);
    expect(res.kpis.savingsRatePercent).toBeNull();
    expect(res.kpis.expenseMomDeltaPercent).toBeNull();
    expect(res.kpis.incomeMomDeltaPercent).toBeNull();
    expect(res.kpis.isCurrentMonth).toBe(false);
    expect(res.kpis.elapsedDays).toBe(30);
    expect(res.kpis.dailyBurnRate).toBe(30_000);
    expect(res.kpis.projectedMonthlyExpense).toBeNull();
  });

  it('always emits exactly 6 chronological slots for trendMode=6m and 7 WIB day slots for trendMode=7d with zero-filled gaps', () => {
    // 2026-11-24 00:30 WIB = 2026-11-23T17:30:00.000Z (tests WIB midnight boundary!)
    const now = new Date('2026-11-23T17:30:00.000Z');
    const txs: DashboardAnalyticsTransactionRow[] = [
      {
        type: 'expense',
        amount: 50_000,
        transaction_date: '2026-11-23T17:15:00.000Z', // 2026-11-24 00:15 WIB -> MUST land on 2026-11-24!
        categories: { id: 'c-1', name: 'Makanan & Minuman' },
      },
      {
        type: 'income',
        amount: 200_000,
        transaction_date: '2026-11-20T03:00:00.000Z', // 2026-11-20 10:00 WIB
      },
      {
        type: 'expense',
        amount: 100_000,
        transaction_date: '2026-06-15T03:00:00.000Z', // 2026-06 (earliest of 6m window)
        categories: { id: 'c-1', name: 'Makanan & Minuman' },
      },
    ];

    const res6m = computeDashboardAnalytics({
      month: '2026-11',
      trendMode: '6m',
      wallets: WALLETS,
      transactions: txs,
      budgets: [],
      debts: [],
      now,
    });
    expect(res6m.cashflowTrend).toHaveLength(6);
    expect(res6m.cashflowTrend.map((p) => p.monthKey)).toEqual([
      '2026-06',
      '2026-07',
      '2026-08',
      '2026-09',
      '2026-10',
      '2026-11',
    ]);
    expect(res6m.cashflowTrend[0]).toMatchObject({
      label: 'Jun',
      income: 0,
      expense: 100_000,
      net: -100_000,
    });
    expect(res6m.cashflowTrend[1]).toMatchObject({
      label: 'Jul',
      income: 0,
      expense: 0,
      net: 0,
    });

    const res7d = computeDashboardAnalytics({
      month: '2026-11',
      trendMode: '7d',
      wallets: WALLETS,
      transactions: txs,
      budgets: [],
      debts: [],
      now,
    });
    expect(res7d.cashflowTrend).toHaveLength(7);
    expect(res7d.cashflowTrend.map((p) => p.dateKey)).toEqual([
      '2026-11-18',
      '2026-11-19',
      '2026-11-20',
      '2026-11-21',
      '2026-11-22',
      '2026-11-23',
      '2026-11-24',
    ]);
    // 2026-11-23T17:15:00Z is 2026-11-24 00:15 WIB -> lands on index 6 (2026-11-24), NOT 2026-11-23
    expect(res7d.cashflowTrend[5].expense).toBe(0);
    expect(res7d.cashflowTrend[6].expense).toBe(50_000);
    expect(res7d.cashflowTrend[2].income).toBe(200_000);
  });
});
