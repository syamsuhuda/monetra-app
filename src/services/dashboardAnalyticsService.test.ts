import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import { validateBackupSnapshotPreview } from './backupService';
import {
  type DashboardAnalyticsBudgetRow,
  type DashboardAnalyticsDebtRow,
  type DashboardAnalyticsRecurringBillRow,
  type DashboardAnalyticsTransactionRow,
  type DashboardAnalyticsWalletRow,
  computeDashboardAnalytics,
  computeEmergencyFundRunway,
  computeSafeToSpend,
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

describe('computeSafeToSpend (Zero-Tolerance Daily Allowance Math)', () => {
  // 2026-11-21 10:00 WIB -> Nov has 30 days -> remainingDays = 30 - 21 + 1 = 10 days (inclusive)
  const NOW_NOV_21 = new Date('2026-11-21T03:00:00.000Z');

  it('uses hybrid_budget when budgets exist (Case A: remainingBudget < operationalBalance)', () => {
    const wallets: DashboardAnalyticsWalletRow[] = [
      { id: 'w-bca', name: 'BCA', current_balance: 5_000_000, is_emergency_fund: false, is_archived: false },
      { id: 'w-ef', name: 'Deposito', current_balance: 20_000_000, is_emergency_fund: true, is_archived: false },
      { id: 'w-arch', name: 'Arsip', current_balance: 9_999_999, is_emergency_fund: false, is_archived: true },
    ];
    const budgets: DashboardAnalyticsBudgetRow[] = [
      { id: 'b-1', category: 'Makanan', monthly_limit: 3_000_000 },
    ];
    const transactions: DashboardAnalyticsTransactionRow[] = [
      { type: 'expense', amount: 1_200_000, transaction_date: '2026-11-10T05:00:00.000Z' },
      // Transfer & future-month expense MUST be excluded from currentMonthOrganicExpense
      { type: 'transfer', amount: 2_000_000, transaction_date: '2026-11-12T05:00:00.000Z' },
      { type: 'expense', amount: 900_000, transaction_date: '2026-12-01T00:00:00+07:00' },
    ];
    const bills: DashboardAnalyticsRecurringBillRow[] = [
      // Due this month -> INCLUDED (300k)
      { amount: 300_000, next_due_date: '2026-11-28', is_active: true },
      // Overdue unpaid -> INCLUDED (100k)
      { amount: 100_000, next_due_date: '2026-11-05', is_active: true },
      // Multi-month VPS due next month -> EXCLUDED
      { amount: 500_000, next_due_date: '2026-12-01', is_active: true },
      // Paused bill -> EXCLUDED
      { amount: 250_000, next_due_date: '2026-11-25', is_active: false },
    ];

    const res = computeSafeToSpend({
      selectedMonth: '2026-11',
      wallets,
      transactions,
      budgets,
      recurringBills: bills,
      now: NOW_NOV_21,
    });

    // operationalBalance = 5_000_000 (archived & emergency fund excluded)
    // remainingBudget = 3_000_000 - 1_200_000 = 1_800_000 (< operationalBalance)
    // committedBillsRemaining = 300_000 + 100_000 = 400_000
    // availableFreePool = 1_800_000 - 400_000 = 1_400_000
    // safeToSpendPerDay = floor(1_400_000 / 10) = 140_000
    expect(res).toEqual({
      isCurrentMonth: true,
      todayWib: '2026-11-21',
      remainingDaysInMonth: 10,
      basis: 'hybrid_budget',
      operationalBalance: 5_000_000,
      emergencyFundBalance: 20_000_000,
      totalMonthlyBudget: 3_000_000,
      currentMonthOrganicExpense: 1_200_000,
      remainingBudget: 1_800_000,
      committedBillsRemaining: 400_000,
      committedBillsCount: 2,
      availableFreePool: 1_400_000,
      safeToSpendPerDay: 140_000,
      isOverCommitted: false,
    });
  });

  it('caps by operationalBalance when liquidity < remainingBudget and prevents double-counting after bill payment', () => {
    const walletsBefore: DashboardAnalyticsWalletRow[] = [
      { id: 'w-bca', name: 'BCA', current_balance: 1_000_000, is_emergency_fund: false },
      { id: 'w-ef', name: 'Dana Darurat', current_balance: 15_000_000, is_emergency_fund: true },
    ];
    const budgets: DashboardAnalyticsBudgetRow[] = [
      { id: 'b-1', category: 'Umum', monthly_limit: 5_000_000 },
    ];

    // Before paying 300k bill: operational=1_000_000, committed=300_000 -> freePool=700_000
    const beforePay = computeSafeToSpend({
      selectedMonth: '2026-11',
      wallets: walletsBefore,
      transactions: [],
      budgets,
      recurringBills: [{ amount: 300_000, next_due_date: '2026-11-25', is_active: true }],
      now: NOW_NOV_21,
    });
    expect(beforePay.availableFreePool).toBe(700_000);
    expect(beforePay.safeToSpendPerDay).toBe(70_000);

    // After paying 300k bill: operational dropped to 700k, expense recorded +300k, next_due_date moved to 2026-12-25
    // -> freePool MUST remain 700_000 (ZERO double-counting!)
    const afterPay = computeSafeToSpend({
      selectedMonth: '2026-11',
      wallets: [
        { id: 'w-bca', name: 'BCA', current_balance: 700_000, is_emergency_fund: false },
        { id: 'w-ef', name: 'Dana Darurat', current_balance: 15_000_000, is_emergency_fund: true },
      ],
      transactions: [
        { type: 'expense', amount: 300_000, transaction_date: '2026-11-21T04:00:00.000Z' },
      ],
      budgets,
      recurringBills: [{ amount: 300_000, next_due_date: '2026-12-25', is_active: true }],
      now: NOW_NOV_21,
    });
    expect(afterPay.committedBillsRemaining).toBe(0);
    expect(afterPay.availableFreePool).toBe(700_000);
    expect(afterPay.safeToSpendPerDay).toBe(70_000);
  });

  it('falls back to operational_balance when no budgets exist, floors fractional Rupiah, handles over-commitment, last day, and past months', () => {
    // 2026-11-28 10:00 WIB -> remainingDays = 30 - 28 + 1 = 3
    const nov28 = new Date('2026-11-28T03:00:00.000Z');
    const noBudgetRes = computeSafeToSpend({
      selectedMonth: '2026-11',
      wallets: [{ id: 'w-1', name: 'Tunai', current_balance: 200_000 }],
      transactions: [],
      budgets: [],
      recurringBills: [{ amount: 100_000, next_due_date: '2026-11-30', is_active: true }],
      now: nov28,
    });
    expect(noBudgetRes.basis).toBe('operational_balance');
    expect(noBudgetRes.remainingBudget).toBeNull();
    expect(noBudgetRes.availableFreePool).toBe(100_000);
    // floor(100_000 / 3) = 33_333 (NEVER 33_334)
    expect(noBudgetRes.safeToSpendPerDay).toBe(33_333);
    expect(noBudgetRes.isOverCommitted).toBe(false);

    // Over-committed: operational 100k < committed 250k -> pool=0, daily=0, isOverCommitted=true
    const overRes = computeSafeToSpend({
      selectedMonth: '2026-11',
      wallets: [{ id: 'w-1', name: 'Tunai', current_balance: 100_000 }],
      transactions: [],
      budgets: [],
      recurringBills: [{ amount: 250_000, next_due_date: '2026-11-29', is_active: true }],
      now: nov28,
    });
    expect(overRes.isOverCommitted).toBe(true);
    expect(overRes.availableFreePool).toBe(0);
    expect(overRes.safeToSpendPerDay).toBe(0);

    // Last day of month: Nov 30 -> remainingDays = 1
    const nov30 = new Date('2026-11-30T15:00:00.000Z'); // 22:00 WIB Nov 30
    const lastDayRes = computeSafeToSpend({
      selectedMonth: '2026-11',
      wallets: [{ id: 'w-1', name: 'Tunai', current_balance: 85_000 }],
      transactions: [],
      budgets: [],
      now: nov30,
    });
    expect(lastDayRes.remainingDaysInMonth).toBe(1);
    expect(lastDayRes.safeToSpendPerDay).toBe(85_000);

    // Past month: remainingDays = 0, safeToSpendPerDay = null (NO division by zero)
    const pastRes = computeSafeToSpend({
      selectedMonth: '2026-10',
      wallets: [{ id: 'w-1', name: 'Tunai', current_balance: 500_000 }],
      transactions: [],
      budgets: [],
      now: nov28,
    });
    expect(pastRes.isCurrentMonth).toBe(false);
    expect(pastRes.remainingDaysInMonth).toBe(0);
    expect(pastRes.safeToSpendPerDay).toBeNull();
  });
});

describe('computeEmergencyFundRunway (Zero-Tolerance Runway & Fallback Math)', () => {
  const NOW_NOV_10 = new Date('2026-11-10T05:00:00.000Z');

  it('averages completed months strictly before currentMonthWIB, excludes archived wallets, and floors 5.99 -> 5.9', () => {
    const wallets: DashboardAnalyticsWalletRow[] = [
      { id: 'w-ops', name: 'BCA', current_balance: 3_000_000, is_emergency_fund: false, is_archived: false },
      { id: 'w-ef1', name: 'RDPU', current_balance: 5_990_000, is_emergency_fund: true, is_archived: false },
      { id: 'w-ef-arch', name: 'Lama', current_balance: 50_000_000, is_emergency_fund: true, is_archived: true },
    ];
    const transactions: DashboardAnalyticsTransactionRow[] = [
      // 3 completed months before Nov 2026: Aug=900k, Sep=1_000k, Oct=1_100k -> avg = 1_000_000
      { type: 'expense', amount: 900_000, transaction_date: '2026-08-15T05:00:00.000Z' },
      { type: 'expense', amount: 1_000_000, transaction_date: '2026-09-15T05:00:00.000Z' },
      { type: 'expense', amount: 1_100_000, transaction_date: '2026-10-15T05:00:00.000Z' },
      // Transfer in Oct MUST be ignored
      { type: 'transfer', amount: 5_000_000, transaction_date: '2026-10-20T05:00:00.000Z' },
      // Unfinished current month (Nov 2026) MUST be excluded from historical avg!
      { type: 'expense', amount: 100_000, transaction_date: '2026-11-05T05:00:00.000Z' },
      // Older than 6 months (Apr 2026) MUST be excluded
      { type: 'expense', amount: 9_000_000, transaction_date: '2026-04-10T05:00:00.000Z' },
    ];

    const res = computeEmergencyFundRunway({
      wallets,
      transactions,
      budgets: [],
      targetMonths: 6,
      now: NOW_NOV_10,
    });

    expect(res).toEqual({
      emergencyFundBalance: 5_990_000,
      emergencyWalletCount: 1,
      emergencyWalletNames: ['RDPU'],
      targetMonths: 6,
      monthlyExpenseBaseline: 1_000_000,
      baselineSource: 'historical_avg',
      baselineMonthsCount: 3,
      // Conservative 1-decimal floor: 5.99 -> 5.9 (NOT 6.0)
      runwayMonths: 5.9,
      targetAmount: 6_000_000,
      shortfallAmount: 10_000,
      // floor(5_990_000 / 6_000_000 * 100) = 99 (NOT 100)
      progressPercent: 99,
    });
  });

  it('follows strict 4-tier fallback (historical_avg -> monthly_budget -> current_month -> none) without Infinity/NaN', () => {
    const efWallets: DashboardAnalyticsWalletRow[] = [
      { id: 'w-ef', name: 'Tabungan Darurat', current_balance: 12_000_000, is_emergency_fund: true },
    ];

    // Priority 2: monthly_budget
    const p2 = computeEmergencyFundRunway({
      wallets: efWallets,
      transactions: [
        { type: 'expense', amount: 500_000, transaction_date: '2026-11-02T05:00:00.000Z' },
      ],
      budgets: [{ id: 'b-1', category: 'Total', monthly_limit: 3_000_000 }],
      targetMonths: 6,
      now: NOW_NOV_10,
    });
    expect(p2.baselineSource).toBe('monthly_budget');
    expect(p2.monthlyExpenseBaseline).toBe(3_000_000);
    expect(p2.runwayMonths).toBe(4);
    expect(p2.targetAmount).toBe(18_000_000);
    expect(p2.shortfallAmount).toBe(6_000_000);
    expect(p2.progressPercent).toBe(66);

    // Priority 3: current_month (no history, no budgets)
    const p3 = computeEmergencyFundRunway({
      wallets: efWallets,
      transactions: [
        { type: 'expense', amount: 2_000_000, transaction_date: '2026-11-02T05:00:00.000Z' },
      ],
      budgets: [],
      targetMonths: 6,
      now: NOW_NOV_10,
    });
    expect(p3.baselineSource).toBe('current_month');
    expect(p3.monthlyExpenseBaseline).toBe(2_000_000);
    expect(p3.runwayMonths).toBe(6);
    expect(p3.shortfallAmount).toBe(0);
    expect(p3.progressPercent).toBe(100);

    // Priority 4: none -> zero division protected (null runway, 0 progress, no Infinity/NaN)
    const p4 = computeEmergencyFundRunway({
      wallets: efWallets,
      transactions: [],
      budgets: [],
      targetMonths: 6,
      now: NOW_NOV_10,
    });
    expect(p4.baselineSource).toBe('none');
    expect(p4.monthlyExpenseBaseline).toBe(0);
    expect(p4.runwayMonths).toBeNull();
    expect(p4.targetAmount).toBe(0);
    expect(p4.shortfallAmount).toBe(0);
    expect(p4.progressPercent).toBe(0);
  });

  it('keeps emergency fund wallet inside totalBalance/Net Worth while separating operationalBalance in computeDashboardAnalytics', () => {
    const res = computeDashboardAnalytics({
      month: '2026-11',
      trendMode: '6m',
      wallets: [
        { id: 'w-bca', name: 'BCA', current_balance: 2_000_000, is_emergency_fund: false },
        { id: 'w-ef', name: 'RDPU', current_balance: 10_000_000, is_emergency_fund: true },
      ],
      transactions: [],
      budgets: [],
      debts: [],
      now: NOW_NOV_10,
    });

    // Net Worth / Total Liquid Balance MUST remain 12_000_000 (unchanged!)
    expect(res.kpis.totalBalance).toBe(12_000_000);
    expect(res.balanceByWallet.totalPositiveBalance).toBe(12_000_000);
    // Safe-to-Spend operationalBalance MUST exclude RDPU
    expect(res.safeToSpend.operationalBalance).toBe(2_000_000);
    expect(res.safeToSpend.emergencyFundBalance).toBe(10_000_000);
    expect(res.emergencyFund.emergencyFundBalance).toBe(10_000_000);
  });

  it('validates both legacy pre-041 and new 041 backup snapshots backward-compatibly', async () => {
    const mockSupabase = {
      from: (table: string) => {
        if (table === 'users') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: { payment_accounts: [] }, error: null }),
              }),
            }),
          };
        }
        return {
          select: () => ({
            eq: async () => ({ count: 0, error: null }),
          }),
        };
      },
    } as unknown as SupabaseClient;

    const wId = '11111111-1111-4111-8111-111111111111';
    const userId = '22222222-2222-4222-8222-222222222222';

    const legacySnapshot = {
      schemaVersion: 1,
      exportedAt: '2026-11-01T00:00:00.000Z',
      userPreferences: { defaultWalletId: wId },
      systemCategoryRefs: [],
      data: {
        wallets: [
          {
            id: wId,
            name: 'BCA',
            slug: 'bca',
            type: 'bank',
            initial_balance: 1_000_000,
            current_balance: 1_000_000,
            is_archived: false,
          },
        ],
      },
    };
    const legacyRes = await validateBackupSnapshotPreview(mockSupabase, userId, legacySnapshot);
    expect(legacyRes.valid).toBe(true);

    const newSnapshot = {
      ...legacySnapshot,
      userPreferences: { defaultWalletId: wId, emergencyFundTargetMonths: 12 },
      data: {
        wallets: [
          {
            ...legacySnapshot.data.wallets[0],
            is_emergency_fund: true,
          },
        ],
      },
    };
    const newRes = await validateBackupSnapshotPreview(mockSupabase, userId, newSnapshot);
    expect(newRes.valid).toBe(true);
  });
});
