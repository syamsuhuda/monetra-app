import { describe, expect, it } from 'vitest';
import {
  computeDashboardAnalytics,
  computeEmergencyFundRunway,
  computeSafeToSpend,
  type DashboardAnalyticsBudgetRow,
  type DashboardAnalyticsDebtRow,
  type DashboardAnalyticsRecurringBillRow,
  type DashboardAnalyticsTransactionRow,
  type DashboardAnalyticsWalletRow,
} from '../../services/dashboardAnalyticsService';
import { computeNextDueDate } from '../../services/recurringBillService';
import { calculateSplitBill } from '../../services/splitBillService';
import { getWibMonthRange } from '../../utils/wibDate';

interface SimWallet {
  id: string;
  name: string;
  initial_balance: number;
  current_balance: number;
  is_emergency_fund: boolean;
  is_archived: boolean;
}

interface SimTx {
  id: string;
  wallet_id: string;
  type: 'income' | 'expense' | 'transfer' | 'adjustment' | 'talangan' | 'pelunasan';
  amount: number;
  signed_delta: number;
  category_name: string;
  transaction_date: string;
  deleted_at: string | null;
}

interface SimDebt {
  id: string;
  direction: 'payable' | 'receivable';
  total_amount: number;
  paid_amount: number;
  status: 'unpaid' | 'partial' | 'paid';
  due_date: string | null;
}

interface SimBill {
  id: string;
  name: string;
  amount: number;
  interval_months: number;
  due_day: number;
  next_due_date: string;
  is_active: boolean;
}

function roundPercent1(numerator: number, denominator: number): number {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return 0;
  }
  return Math.round((numerator * 1000) / denominator) / 10;
}

/**
 * Deterministic PRNG (Mulberry32) so 5-year simulation is 100% reproducible.
 */
function createSeededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Stress Test 1 — 5-Year Multi-Currency-Free IDR Accounting & Leap-Year Simulation (2024–2028)', () => {
  it('advances anchor due_day 29/30/31 accurately across 2 leap years (2024 & 2028) for cycles 1, 2, 3, 6, 12 months', () => {
    // Anchor 31, monthly across 2024 (leap year: Feb 29) and 2025 (non-leap: Feb 28)
    let cur = '2024-01-31';
    const expectedMonthly31 = [
      '2024-02-29',
      '2024-03-31',
      '2024-04-30',
      '2024-05-31',
      '2024-06-30',
      '2024-07-31',
      '2024-08-31',
      '2024-09-30',
      '2024-10-31',
      '2024-11-30',
      '2024-12-31',
      '2025-01-31',
      '2025-02-28',
      '2025-03-31',
    ];
    for (const exp of expectedMonthly31) {
      cur = computeNextDueDate(cur, 31, 1);
      expect(cur).toBe(exp);
    }

    // Anchor 29, annual from leap day 2024-02-29 -> 2025..2027 Feb 28 -> 2028 Feb 29!
    let annual29 = '2024-02-29';
    expect((annual29 = computeNextDueDate(annual29, 29, 12))).toBe('2025-02-28');
    expect((annual29 = computeNextDueDate(annual29, 29, 12))).toBe('2026-02-28');
    expect((annual29 = computeNextDueDate(annual29, 29, 12))).toBe('2027-02-28');
    expect((annual29 = computeNextDueDate(annual29, 29, 12))).toBe('2028-02-29');

    // Anchor 30, 2-month, 3-month, 6-month cycles over 5 years (zero drift, always valid YYYY-MM-DD)
    for (const [dueDay, interval] of [
      [29, 2],
      [30, 3],
      [31, 6],
      [31, 12],
    ] as const) {
      let d = `2024-01-${dueDay}`;
      for (let step = 0; step < Math.ceil(60 / interval); step++) {
        const next = computeNextDueDate(d, dueDay, interval);
        expect(next > d).toBe(true);
        const monthNum = Number.parseInt(next.slice(5, 7), 10);
        const dayNum = Number.parseInt(next.slice(8, 10), 10);
        if (monthNum !== 2 && [1, 3, 5, 7, 8, 10, 12].includes(monthNum)) {
          expect(dayNum).toBe(dueDay);
        }
        d = next;
      }
    }
  });

  it('simulates 5 years (60 months, 2,500+ mixed mutations) preserving balance >= 0, drift === 0, Net Worth, Cashflow Purity, Safe-to-Spend & Runway', () => {
    const rng = createSeededRng(20240101);
    const wallets: SimWallet[] = [
      {
        id: 'w-bca',
        name: 'BCA',
        initial_balance: 8_000_000,
        current_balance: 8_000_000,
        is_emergency_fund: false,
        is_archived: false,
      },
      {
        id: 'w-gopay',
        name: 'GoPay',
        initial_balance: 1_500_000,
        current_balance: 1_500_000,
        is_emergency_fund: false,
        is_archived: false,
      },
      {
        id: 'w-ef',
        name: 'Tabungan Darurat',
        initial_balance: 15_000_000,
        current_balance: 15_000_000,
        is_emergency_fund: true,
        is_archived: false,
      },
      {
        id: 'w-archived',
        name: 'OVO Lama',
        initial_balance: 0,
        current_balance: 0,
        is_emergency_fund: false,
        is_archived: true,
      },
    ];

    const transactions: SimTx[] = [];
    const debts: SimDebt[] = [];
    const bills: SimBill[] = [
      {
        id: 'b-spotify',
        name: 'Spotify',
        amount: 55_000,
        interval_months: 1,
        due_day: 31,
        next_due_date: '2024-01-31',
        is_active: true,
      },
      {
        id: 'b-vps',
        name: 'Sewa VPS',
        amount: 150_000,
        interval_months: 3,
        due_day: 30,
        next_due_date: '2024-01-30',
        is_active: true,
      },
      {
        id: 'b-domain',
        name: 'Domain Tahunan',
        amount: 215_000,
        interval_months: 12,
        due_day: 29,
        next_due_date: '2024-02-29',
        is_active: true,
      },
    ];

    const budgets: DashboardAnalyticsBudgetRow[] = [
      { id: 'bg-1', category: 'Makanan & Minuman', monthly_limit: 2_500_000 },
      { id: 'bg-2', category: 'Transportasi', monthly_limit: 800_000 },
      { id: 'bg-3', category: 'Tagihan', monthly_limit: 600_000 },
    ];

    let txCounter = 0;
    let rejectedNegativeAttempts = 0;

    // Atomic ledger mutator enforcing strict balance >= 0
    const applyMutation = (params: {
      wallet: SimWallet;
      type: SimTx['type'];
      amount: number;
      signedDelta: number;
      category: string;
      dateIso: string;
    }): SimTx | null => {
      if (params.wallet.is_archived) return null;
      const nextBal = params.wallet.current_balance + params.signedDelta;
      if (nextBal < 0) {
        rejectedNegativeAttempts += 1;
        return null;
      }
      params.wallet.current_balance = nextBal;
      const tx: SimTx = {
        id: `tx-${++txCounter}`,
        wallet_id: params.wallet.id,
        type: params.type,
        amount: params.amount,
        signed_delta: params.signedDelta,
        category_name: params.category,
        transaction_date: params.dateIso,
        deleted_at: null,
      };
      transactions.push(tx);
      return tx;
    };

    const softDeleteTx = (tx: SimTx): boolean => {
      if (tx.deleted_at) return false;
      const wallet = wallets.find((w) => w.id === tx.wallet_id);
      if (!wallet) return false;
      const revertedBalance = wallet.current_balance - tx.signed_delta;
      if (revertedBalance < 0) {
        rejectedNegativeAttempts += 1;
        return false;
      }
      wallet.current_balance = revertedBalance;
      tx.deleted_at = tx.transaction_date;
      return true;
    };

    const editTxAmount = (tx: SimTx, newAmount: number): boolean => {
      if (tx.deleted_at || (tx.type !== 'expense' && tx.type !== 'income')) return false;
      const wallet = wallets.find((w) => w.id === tx.wallet_id);
      if (!wallet) return false;
      const newSigned = tx.type === 'income' ? newAmount : -newAmount;
      const candidateBal = wallet.current_balance - tx.signed_delta + newSigned;
      if (candidateBal < 0) {
        rejectedNegativeAttempts += 1;
        return false;
      }
      wallet.current_balance = candidateBal;
      tx.amount = newAmount;
      tx.signed_delta = newSigned;
      return true;
    };

    const activeBca = wallets[0];
    const activeGopay = wallets[1];
    const activeEf = wallets[2];

    const expenseCategories = ['Makanan & Minuman', 'Transportasi', 'Belanja', 'Hiburan', 'Kesehatan'];

    // Run 60 consecutive months: 2024-01 through 2028-12
    for (let year = 2024; year <= 2028; year++) {
      for (let month = 1; month <= 12; month++) {
        const monthStr = `${year}-${String(month).padStart(2, '0')}`;
        const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
        let expectedOrganicIncome = 0;
        let expectedOrganicExpense = 0;

        // Day 1: Monthly salary (organic income)
        const salary = 9_500_000 + Math.floor(rng() * 1_500_000);
        const salTx = applyMutation({
          wallet: activeBca,
          type: 'income',
          amount: salary,
          signedDelta: salary,
          category: 'Gaji',
          dateIso: `${monthStr}-01T09:00:00+07:00`,
        });
        expect(salTx).not.toBeNull();
        expectedOrganicIncome += salary;

        // Day 2: Transfer BCA -> GoPay (wealth-neutral) + BI-FAST admin fee Rp2.500 (organic expense)
        const topup = 1_500_000;
        const adminFee = 2_500;
        if (activeBca.current_balance >= topup + adminFee) {
          applyMutation({
            wallet: activeBca,
            type: 'transfer',
            amount: topup,
            signedDelta: -topup,
            category: 'Transfer',
            dateIso: `${monthStr}-02T10:00:00+07:00`,
          });
          applyMutation({
            wallet: activeGopay,
            type: 'transfer',
            amount: topup,
            signedDelta: topup,
            category: 'Transfer',
            dateIso: `${monthStr}-02T10:00:00+07:00`,
          });
          applyMutation({
            wallet: activeBca,
            type: 'expense',
            amount: adminFee,
            signedDelta: -adminFee,
            category: 'Lainnya',
            dateIso: `${monthStr}-02T10:00:01+07:00`,
          });
          expectedOrganicExpense += adminFee;
        }

        // Day 3: Transfer to Emergency Fund (wealth-neutral, MUST NOT be organic expense)
        const efSave = 500_000;
        if (activeBca.current_balance >= efSave) {
          applyMutation({
            wallet: activeBca,
            type: 'transfer',
            amount: efSave,
            signedDelta: -efSave,
            category: 'Transfer',
            dateIso: `${monthStr}-03T11:00:00+07:00`,
          });
          applyMutation({
            wallet: activeEf,
            type: 'transfer',
            amount: efSave,
            signedDelta: efSave,
            category: 'Transfer',
            dateIso: `${monthStr}-03T11:00:00+07:00`,
          });
        }

        // Daily expenses (35+ per month -> 2,100+ over 5 years)
        const monthExpenseTxs: SimTx[] = [];
        for (let d = 1; d <= daysInMonth; d++) {
          const dayStr = String(d).padStart(2, '0');
          const cat = expenseCategories[(year + month + d) % expenseCategories.length];
          const amt = 15_000 + Math.floor(rng() * 140_000);
          const wallet = d % 2 === 0 ? activeGopay : activeBca;
          const tx = applyMutation({
            wallet,
            type: 'expense',
            amount: amt,
            signedDelta: -amt,
            category: cat,
            dateIso: `${monthStr}-${dayStr}T12:30:00+07:00`,
          });
          if (tx) {
            expectedOrganicExpense += amt;
            monthExpenseTxs.push(tx);
          }
        }

        // Odd-rupiah Split Bill with talangan (host expense = organic; friend talangan = financing/neutral)
        const splitGrandTotal = 100_001 + Math.floor(rng() * 77_777);
        const splitRes = calculateSplitBill({
          merchant: `Resto ${monthStr}`,
          grand_total: splitGrandTotal,
          mode: 'equal',
          equal_count: 3,
          items: [
            { name: 'Menu Paket', qty: 1, unit_price: splitGrandTotal, subtotal: splitGrandTotal },
          ],
          people: [
            { name: 'Saya', is_self: true, items: [] },
            { name: 'Teman A', is_self: false, items: [] },
            { name: 'Teman B', is_self: false, items: [] },
          ],
        });
        expect(splitRes.my_total + splitRes.others_total).toBe(splitGrandTotal);
        if (activeBca.current_balance >= splitGrandTotal) {
          applyMutation({
            wallet: activeBca,
            type: 'expense',
            amount: splitRes.my_total,
            signedDelta: -splitRes.my_total,
            category: 'Makanan & Minuman',
            dateIso: `${monthStr}-10T19:00:00+07:00`,
          });
          expectedOrganicExpense += splitRes.my_total;
          applyMutation({
            wallet: activeBca,
            type: 'talangan',
            amount: splitRes.others_total,
            signedDelta: -splitRes.others_total,
            category: 'Lainnya',
            dateIso: `${monthStr}-10T19:00:01+07:00`,
          });
          debts.push({
            id: `debt-rcvb-${monthStr}`,
            direction: 'receivable',
            total_amount: splitRes.others_total,
            paid_amount: 0,
            status: 'unpaid',
            due_date: `${monthStr}-20`,
          });
        }

        // Payable debt creation + partial repayment (financing cashflow — NEVER organic)
        if (month % 3 === 0) {
          const borrowAmt = 400_000;
          applyMutation({
            wallet: activeBca,
            type: 'pelunasan',
            amount: borrowAmt,
            signedDelta: borrowAmt,
            category: 'Lainnya',
            dateIso: `${monthStr}-12T14:00:00+07:00`,
          });
          debts.push({
            id: `debt-pay-${monthStr}`,
            direction: 'payable',
            total_amount: borrowAmt,
            paid_amount: 0,
            status: 'unpaid',
            due_date: `${monthStr}-28`,
          });
        }

        // Settle oldest open receivable & payable partially (pelunasan — NEVER organic)
        const openRcvb = debts.find((d) => d.direction === 'receivable' && d.status !== 'paid');
        if (openRcvb) {
          const rem = openRcvb.total_amount - openRcvb.paid_amount;
          const payPart = Math.max(1, Math.ceil(rem / 2));
          applyMutation({
            wallet: activeBca,
            type: 'pelunasan',
            amount: payPart,
            signedDelta: payPart,
            category: 'Lainnya',
            dateIso: `${monthStr}-18T15:00:00+07:00`,
          });
          openRcvb.paid_amount += payPart;
          openRcvb.status = openRcvb.paid_amount >= openRcvb.total_amount ? 'paid' : 'partial';
        }
        const openPay = debts.find((d) => d.direction === 'payable' && d.status !== 'paid');
        if (openPay) {
          const rem = openPay.total_amount - openPay.paid_amount;
          const payPart = Math.max(1, Math.ceil(rem / 2));
          if (activeBca.current_balance >= payPart) {
            applyMutation({
              wallet: activeBca,
              type: 'pelunasan',
              amount: payPart,
              signedDelta: -payPart,
              category: 'Lainnya',
              dateIso: `${monthStr}-22T15:00:00+07:00`,
            });
            openPay.paid_amount += payPart;
            openPay.status = openPay.paid_amount >= openPay.total_amount ? 'paid' : 'partial';
          }
        }

        // Pay recurring bills due in this month with actual_amount differing from estimate
        const monthEndYmd = `${monthStr}-${String(daysInMonth).padStart(2, '0')}`;
        for (const bill of bills) {
          if (bill.is_active && bill.next_due_date <= monthEndYmd) {
            const actualAmt = bill.amount + ((year + month) % 2 === 0 ? 3_500 : -2_000);
            const paid = applyMutation({
              wallet: activeBca,
              type: 'expense',
              amount: actualAmt,
              signedDelta: -actualAmt,
              category: 'Tagihan',
              dateIso: `${bill.next_due_date}T08:30:00+07:00`,
            });
            if (paid) {
              expectedOrganicExpense += actualAmt;
              bill.next_due_date = computeNextDueDate(
                bill.next_due_date,
                bill.due_day,
                bill.interval_months,
              );
            }
          }
        }

        // Balance adjustment (+ or -) — MUST NOT affect organic cashflow
        const adjSign = month % 2 === 0 ? 1 : -1;
        const adjAmt = 7_500;
        applyMutation({
          wallet: activeGopay,
          type: 'adjustment',
          amount: adjAmt,
          signedDelta: adjSign * adjAmt,
          category: 'Penyesuaian',
          dateIso: `${monthStr}-24T17:00:00+07:00`,
        });

        // Edit one expense & soft-delete another expense in this month
        if (monthExpenseTxs.length >= 2) {
          const toEdit = monthExpenseTxs[0];
          const oldAmt = toEdit.amount;
          const newAmt = oldAmt + 5_000;
          if (editTxAmount(toEdit, newAmt)) {
            expectedOrganicExpense += newAmt - oldAmt;
          }
          const toDel = monthExpenseTxs[1];
          if (softDeleteTx(toDel)) {
            expectedOrganicExpense -= toDel.amount;
          }
        }

        // Deliberate adversarial overdraft probe -> MUST be rejected (balance stays >= 0)
        const overdraftRes = applyMutation({
          wallet: activeGopay,
          type: 'expense',
          amount: activeGopay.current_balance + 1,
          signedDelta: -(activeGopay.current_balance + 1),
          category: 'Belanja',
          dateIso: `${monthStr}-26T18:00:00+07:00`,
        });
        expect(overdraftRes).toBeNull();

        // === CHECKPOINT VERIFICATION EVERY SINGLE MONTH (60 CHECKPOINTS) ===
        // 1. Non-negativity + Ledger Drift === 0 on every wallet
        for (const w of wallets) {
          expect(w.current_balance).toBeGreaterThanOrEqual(0);
          const ledgerSum = transactions
            .filter((t) => t.wallet_id === w.id && t.deleted_at === null)
            .reduce((s, t) => s + t.signed_delta, 0);
          const computedBal = w.initial_balance + ledgerSum;
          expect(computedBal - w.current_balance).toBe(0);
        }

        // 2. Net Worth Exact Equation (toggling is_emergency_fund must NOT change Net Worth)
        const liquidActive = wallets
          .filter((w) => !w.is_archived)
          .reduce((s, w) => s + w.current_balance, 0);
        const activeReceivable = debts
          .filter((d) => d.direction === 'receivable' && d.status !== 'paid')
          .reduce((s, d) => s + (d.total_amount - d.paid_amount), 0);
        const activePayable = debts
          .filter((d) => d.direction === 'payable' && d.status !== 'paid')
          .reduce((s, d) => s + (d.total_amount - d.paid_amount), 0);
        const netWorth = liquidActive + activeReceivable - activePayable;
        const operationalSum = wallets
          .filter((w) => !w.is_archived && !w.is_emergency_fund)
          .reduce((s, w) => s + w.current_balance, 0);
        const emergencySum = wallets
          .filter((w) => !w.is_archived && w.is_emergency_fund)
          .reduce((s, w) => s + w.current_balance, 0);
        expect(operationalSum + emergencySum + activeReceivable - activePayable).toBe(netWorth);

        // 3. Run real computeDashboardAnalytics, computeSafeToSpend, computeEmergencyFundRunway
        const activeTxRows: DashboardAnalyticsTransactionRow[] = transactions
          .filter((t) => t.deleted_at === null)
          .map((t) => ({
            type: t.type,
            amount: t.amount,
            transaction_date: t.transaction_date,
            categories: { id: t.category_name.toLowerCase(), name: t.category_name },
          }));
        const walletRows: DashboardAnalyticsWalletRow[] = wallets.map((w) => ({
          id: w.id,
          name: w.name,
          current_balance: w.current_balance,
          is_emergency_fund: w.is_emergency_fund,
          is_archived: w.is_archived,
        }));
        const debtRows: DashboardAnalyticsDebtRow[] = debts.map((d) => ({
          direction: d.direction,
          total_amount: d.total_amount,
          paid_amount: d.paid_amount,
          status: d.status,
          due_date: d.due_date,
        }));
        const billRows: DashboardAnalyticsRecurringBillRow[] = bills.map((b) => ({
          amount: b.amount,
          next_due_date: b.next_due_date,
          is_active: b.is_active,
        }));

        const checkpointNow = new Date(`${monthStr}-15T12:00:00+07:00`);
        const analytics = computeDashboardAnalytics({
          month: monthStr,
          trendMode: '6m',
          wallets: walletRows,
          transactions: activeTxRows,
          budgets,
          debts: debtRows,
          recurringBills: billRows,
          emergencyFundTargetMonths: 6,
          now: checkpointNow,
        });

        // Cashflow Purity 100%
        expect(analytics.kpis.monthlyIncome).toBe(expectedOrganicIncome);
        expect(analytics.kpis.monthlyExpense).toBe(expectedOrganicExpense);
        expect(analytics.kpis.netCashflow).toBe(expectedOrganicIncome - expectedOrganicExpense);
        expect(analytics.kpis.totalBalance).toBe(liquidActive);

        // Safe-to-Spend & Emergency Fund Runway: zero NaN, Infinity, or negative
        const sts = computeSafeToSpend({
          selectedMonth: monthStr,
          wallets: walletRows,
          transactions: activeTxRows,
          budgets,
          recurringBills: billRows,
          now: checkpointNow,
        });
        expect(sts.isCurrentMonth).toBe(true);
        expect(sts.safeToSpendPerDay).not.toBeNull();
        expect(Number.isFinite(sts.safeToSpendPerDay!)).toBe(true);
        expect(sts.safeToSpendPerDay!).toBeGreaterThanOrEqual(0);
        expect(sts.operationalBalance).toBe(operationalSum);
        expect(sts.emergencyFundBalance).toBe(emergencySum);

        const ef = computeEmergencyFundRunway({
          wallets: walletRows,
          transactions: activeTxRows,
          budgets,
          targetMonths: 6,
          now: checkpointNow,
        });
        expect(ef.emergencyFundBalance).toBe(emergencySum);
        expect(Number.isFinite(ef.progressPercent)).toBe(true);
        expect(ef.progressPercent).toBeGreaterThanOrEqual(0);
        expect(ef.progressPercent).toBeLessThanOrEqual(100);
        if (ef.runwayMonths !== null) {
          expect(Number.isFinite(ef.runwayMonths)).toBe(true);
          expect(ef.runwayMonths).toBeGreaterThanOrEqual(0);
        }

        // Rounding parity between /dashboard and /dashboard/analytics
        const monthRange = getWibMonthRange(monthStr);
        const startMs = Date.parse(monthRange.startIso);
        const endMs = Date.parse(monthRange.endExclusiveIso);
        const dashFoodSpent = activeTxRows
          .filter(
            (t) =>
              t.type === 'expense' &&
              Date.parse(t.transaction_date) >= startMs &&
              Date.parse(t.transaction_date) < endMs &&
              (Array.isArray(t.categories) ? t.categories[0]?.name : t.categories?.name) ===
                'Makanan & Minuman',
          )
          .reduce((s, t) => s + t.amount, 0);
        const dashFoodBudgetPct = roundPercent1(dashFoodSpent, 2_500_000);
        const analyticsFoodAlert = analytics.kpis.topBudgetAlerts.find(
          (a) => a.categoryName === 'Makanan & Minuman',
        );
        if (analyticsFoodAlert) {
          expect(analyticsFoodAlert.usagePercent).toBe(dashFoodBudgetPct);
        }
      }
    }

    expect(transactions.length).toBeGreaterThan(2_200);
    expect(rejectedNegativeAttempts).toBeGreaterThanOrEqual(60);
  });
});
