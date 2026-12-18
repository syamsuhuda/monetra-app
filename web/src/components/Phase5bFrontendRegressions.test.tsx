import fs from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FinancialDataProvider,
  useFinancialData,
} from "../context/FinancialDataContext";
import * as api from "../lib/api";
import { ApiError } from "../lib/api";
import {
  encryptBackupSnapshot,
  type BackupSnapshot,
} from "../lib/backupCrypto";
import { sanitizeExcelText } from "../lib/excelReportBuilder";
import type {
  DashboardAnalyticsResponse,
  DebtListResponse,
  RecurringBillItem,
  ReconciliationOverviewResponse,
  WebDashboardResponse,
} from "../types/chat";
import { AuditReconcileSheet } from "./audit/AuditReconcileSheet";
import { BackupRestoreSheet } from "./BackupRestoreSheet";
import { ChatReconciliationCard } from "./chat/ChatReconciliationCard";
import { DashboardTab } from "./DashboardTab";
import { EmergencyFundCard } from "./dashboard/EmergencyFundCard";
import { SafeToSpendCard } from "./dashboard/SafeToSpendCard";
import { DebtsSubTab } from "./DebtsSubTab";
import { HistoryTab } from "./HistoryTab";
import { RecurringBillsSubTab } from "./RecurringBillsSubTab";
import { SettingsSheet } from "./SettingsSheet";

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>(
    "../lib/api",
  );
  return {
    ...actual,
    fetchRecurringBills: vi.fn(),
    fetchCategories: vi.fn(),
    payRecurringBill: vi.fn(),
    updateRecurringBill: vi.fn(),
    fetchDebts: vi.fn(),
    recordDebtPayment: vi.fn(),
    fetchReconciliationOverview: vi.fn(),
    fetchLedgerHealth: vi.fn(),
    fetchReconciliationHistory: vi.fn(),
    submitReconciliation: vi.fn(),
    fetchTransactions: vi.fn(),
    fetchDashboard: vi.fn(),
    fetchDashboardAnalytics: vi.fn(),
    fetchManagedWallets: vi.fn(),
    updateEmergencyFundTarget: vi.fn(),
    fetchPaymentAccounts: vi.fn(),
    validateBackupSnapshot: vi.fn(),
  };
});

const SAMPLE_BILL: RecurringBillItem = {
  id: "bill-1",
  userId: "u-1",
  name: "Spotify Family",
  amount: 86_000,
  categoryId: null,
  categoryName: "Tagihan",
  defaultWalletId: "w-bca",
  defaultWalletName: "BCA",
  intervalMonths: 1,
  dueDay: 15,
  nextDueDate: "2026-12-15",
  reminderDaysBefore: [1, 0],
  isActive: true,
  notes: "Paket utama",
  daysUntilDue: 0,
  cycleLabel: "Bulanan",
  dueStatusLabel: "Hari ini",
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-12-01T08:00:00Z",
};

const WALLETS = [
  { id: "w-bca", name: "BCA", balance: 1_500_000 },
  { id: "w-gopay", name: "GoPay", balance: 500_000 },
];

describe("Fase 5B — Frontend Sync, Dashboard, Security Headers, Excel & DR Regressions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.fetchManagedWallets).mockResolvedValue({
      wallets: [],
      defaultWalletId: null,
    });
  });

  it("CONC-C1/H7: RecurringBillsSubTab sends expectedCycleDueDate on pay and dirty-only fields + expectedUpdatedAt on edit", async () => {
    const user = userEvent.setup();
    vi.mocked(api.fetchRecurringBills).mockResolvedValue({
      bills: [SAMPLE_BILL],
      summary: {
        activeCount: 1,
        pausedCount: 0,
        dueThisMonthCount: 1,
        dueThisMonthTotal: 86_000,
        overdueCount: 0,
        dueTodayCount: 1,
        urgentCount: 1,
        todayWib: "2026-12-15",
        currentMonthWib: "2026-12",
      },
    });
    vi.mocked(api.fetchCategories).mockResolvedValue([]);
    vi.mocked(api.payRecurringBill).mockResolvedValue({
      ok: true,
      payment: {
        paymentId: "pay-1",
        transactionId: "tx-1",
        billId: "bill-1",
        billName: "Spotify Family",
        cycleDueDate: "2026-12-15",
        nextDueDate: "2027-01-15",
        paidDate: "2026-12-15",
        amountPaid: 86_000,
        walletId: "w-bca",
        walletName: "BCA",
        walletBalance: 1_414_000,
        totalBalance: 1_914_000,
        transactionDate: "2026-12-15T08:00:00+07:00",
      },
    });
    vi.mocked(api.updateRecurringBill).mockResolvedValue({
      ok: true,
      bill: { ...SAMPLE_BILL, amount: 90_000 },
    });

    render(
      <FinancialDataProvider>
        <RecurringBillsSubTab
          token="tok"
          wallets={WALLETS}
          onUnauthorized={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    const payBtn = await screen.findByRole("button", { name: /Tandai Dibayar/i });
    await user.click(payBtn);
    await user.click(screen.getByRole("button", { name: /Konfirmasi Dibayar/i }));

    await waitFor(() => {
      expect(api.payRecurringBill).toHaveBeenCalledWith(
        "tok",
        "bill-1",
        expect.objectContaining({
          walletId: "w-bca",
          actualAmount: 86_000,
          expectedCycleDueDate: "2026-12-15",
        }),
        expect.any(Function),
        expect.any(String),
      );
    });

    // Edit only nominal -> must NOT send nextDueDate, MUST send expectedUpdatedAt
    await user.click(screen.getByRole("button", { name: /Edit Spotify Family/i }));
    const amountInput = screen.getByPlaceholderText("55.000");
    await user.clear(amountInput);
    await user.type(amountInput, "90000");
    await user.click(screen.getByRole("button", { name: /Simpan Perubahan/i }));

    await waitFor(() => {
      expect(api.updateRecurringBill).toHaveBeenCalledWith(
        "tok",
        "bill-1",
        {
          amount: 90_000,
          expectedUpdatedAt: "2026-12-01T08:00:00Z",
        },
        expect.any(Function),
      );
    });
  });

  it("CONC-C2: DebtsSubTab preserves Idempotency-Key on 409 REQUEST_IN_PROGRESS and rotates on other 4xx", async () => {
    const user = userEvent.setup();
    const debtsResponse: DebtListResponse = {
      debts: [
        {
          id: "d-1",
          direction: "payable",
          counterpartyName: "Budi",
          totalAmount: 100_000,
          paidAmount: 0,
          remainingAmount: 100_000,
          dueDate: null,
          lastRemindedDate: null,
          note: null,
          status: "unpaid",
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-01T00:00:00Z",
          payments: [],
        },
      ],
      summary: {
        totalPayableRemaining: 100_000,
        totalReceivableRemaining: 0,
        activePayableCount: 1,
        activeReceivableCount: 0,
      },
    };
    vi.mocked(api.fetchDebts).mockResolvedValue(debtsResponse);

    const seenKeys: string[] = [];
    vi.mocked(api.recordDebtPayment)
      .mockImplementationOnce(async (_tok, _id, _body, key) => {
        seenKeys.push(key);
        throw new ApiError("Sedang diproses", 409, { code: "REQUEST_IN_PROGRESS" });
      })
      .mockImplementationOnce(async (_tok, _id, _body, key) => {
        seenKeys.push(key);
        throw new ApiError("Saldo tidak cukup", 422, { code: "INSUFFICIENT_BALANCE" });
      })
      .mockImplementationOnce(async (_tok, _id, _body, key) => {
        seenKeys.push(key);
        return {
          debt: debtsResponse.debts[0] as unknown as Record<string, unknown>,
          payment: {
            id: "p-1",
            debtId: "d-1",
            walletId: "w-bca",
            walletName: "BCA",
            amount: 100_000,
            note: null,
            paidAt: "2026-12-15T00:00:00Z",
          },
          updatedWalletBalance: 1_400_000,
        };
      });

    render(
      <FinancialDataProvider>
        <DebtsSubTab token="tok" wallets={WALLETS} onUnauthorized={vi.fn()} />
      </FinancialDataProvider>,
    );

    await user.click(await screen.findByRole("button", { name: /Bayar \/ Cicil/i }));
    await user.click(screen.getByRole("button", { name: /BCA/i }));

    const submitBtn = screen.getByRole("button", { name: /Bayar Rp100\.000 dari BCA/i });
    await user.click(submitBtn); // Attempt 1 -> 409 REQUEST_IN_PROGRESS (must keep key)
    await waitFor(() => expect(seenKeys).toHaveLength(1));

    await user.click(submitBtn); // Attempt 2 -> 422 INSUFFICIENT_BALANCE (same key as 1, then rotates)
    await waitFor(() => expect(seenKeys).toHaveLength(2));
    expect(seenKeys[1]).toBe(seenKeys[0]);

    await user.click(submitBtn); // Attempt 3 -> succeeds with rotated key
    await waitFor(() => expect(seenKeys).toHaveLength(3));
    expect(seenKeys[2]).not.toBe(seenKeys[1]);
  });

  it("CONC-H2: AuditReconcileSheet & ChatReconciliationCard send expectedRecordedBalance and refresh on 409 STALE_WALLET_BALANCE", async () => {
    const user = userEvent.setup();
    const overview: ReconciliationOverviewResponse = {
      wallets: [
        {
          accountId: "w-bca",
          accountName: "BCA",
          walletType: "bank",
          balance: 1_500_000,
          lastReconciledAt: null,
          freshnessStatus: "never",
          daysSinceReconciled: null,
          transactionsSinceCheckpointCount: 0,
          recentTransactionsSinceCheckpoint: [],
        },
      ],
      categories: { expense: [], income: [] },
    };
    vi.mocked(api.fetchReconciliationOverview).mockResolvedValue(overview);
    vi.mocked(api.fetchLedgerHealth).mockResolvedValue({
      isAllHealthy: true,
      totalDriftCount: 0,
      accounts: [],
      flaggedTransactions: [],
    });
    vi.mocked(api.fetchReconciliationHistory).mockResolvedValue([]);
    vi.mocked(api.submitReconciliation).mockRejectedValue(
      new ApiError("Saldo berubah", 409, { code: "STALE_WALLET_BALANCE" }),
    );

    const onDataChanged = vi.fn();
    render(
      <AuditReconcileSheet
        isOpen
        token="tok"
        onUnauthorized={vi.fn()}
        onClose={vi.fn()}
        onDataChanged={onDataChanged}
      />,
    );

    const input = await screen.findByLabelText(/Saldo Nyata/i);
    await user.type(input, "1500000");
    await user.click(screen.getByRole("button", { name: /Sudah Cocok/i }));

    await waitFor(() => {
      expect(api.submitReconciliation).toHaveBeenCalledWith(
        "tok",
        expect.objectContaining({
          accountId: "w-bca",
          actualBalance: 1_500_000,
          expectedRecordedBalance: 1_500_000,
        }),
        expect.any(Function),
      );
      expect(onDataChanged).toHaveBeenCalled();
    });

    // ChatReconciliationCard also sends expectedRecordedBalance and refreshes on 409
    const onReconciled = vi.fn();
    render(
      <ChatReconciliationCard
        preview={{
          accountId: "w-bca",
          accountName: "BCA",
          recordedBalance: 1_500_000,
          actualBalance: 1_450_000,
          delta: -50_000,
          lastReconciledAt: null,
          recentTransactions: [],
        }}
        token="tok"
        onUnauthorized={vi.fn()}
        onReconciled={onReconciled}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: /Sesuaikan Saldo \(Adjustment\)/i }),
    );
    await waitFor(() => {
      expect(api.submitReconciliation).toHaveBeenLastCalledWith(
        "tok",
        expect.objectContaining({
          expectedRecordedBalance: 1_500_000,
        }),
        expect.any(Function),
      );
      expect(onReconciled).toHaveBeenCalled();
    });
  });

  it("CONC-H6: FinancialDataProvider bumps dataVersion on visibilitychange/focus throttled by 5000ms", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T10:00:00Z"));
    let latestVersion = -1;
    function Observer() {
      const { dataVersion } = useFinancialData();
      latestVersion = dataVersion;
      return <span data-testid="ver">{dataVersion}</span>;
    }

    render(
      <FinancialDataProvider>
        <Observer />
      </FinancialDataProvider>,
    );
    expect(latestVersion).toBe(0);

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(latestVersion).toBe(1);

    // Within 5s throttle window -> ignored
    act(() => {
      vi.advanceTimersByTime(2_000);
      window.dispatchEvent(new Event("focus"));
    });
    expect(latestVersion).toBe(1);

    // After 5s -> triggers again
    act(() => {
      vi.advanceTimersByTime(3_500);
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(latestVersion).toBe(2);

    vi.useRealTimers();
  });

  it("CONC-L2: HistoryTab deduplicates transaction rows by id when paginating append=true", async () => {
    const user = userEvent.setup();
    const tx1 = {
      id: "tx-1",
      walletId: "w-bca",
      walletName: "BCA",
      categoryId: null,
      categoryName: "Makan",
      categorySlug: "makan",
      categoryIcon: "🍜",
      type: "expense" as const,
      amount: 20_000,
      description: "Bakso",
      source: "web",
      transactionDate: "2026-12-15T05:00:00Z",
      createdAt: "2026-12-15T05:00:00Z",
    };
    const tx2 = { ...tx1, id: "tx-2", description: "Es Jeruk", amount: 8_000 };

    vi.mocked(api.fetchTransactions)
      .mockResolvedValueOnce({
        month: "2026-12",
        transactions: [tx1],
        wallets: WALLETS,
        categories: [],
        summary: { totalIncome: 0, totalExpense: 28_000, netCashflow: -28_000, count: 2 },
        pagination: { limit: 50, offset: 0, hasMore: true },
      })
      .mockResolvedValueOnce({
        month: "2026-12",
        // Overlapping tx-1 returned by offset shift + new tx-2
        transactions: [tx1, tx2],
        wallets: WALLETS,
        categories: [],
        summary: { totalIncome: 0, totalExpense: 28_000, netCashflow: -28_000, count: 2 },
        pagination: { limit: 50, offset: 1, hasMore: false },
      });

    render(
      <FinancialDataProvider>
        <HistoryTab
          token="tok"
          onUnauthorized={vi.fn()}
          onGoToChatWithPrompt={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    await screen.findByText("Bakso");
    await user.click(screen.getByRole("button", { name: /Muat Lebih Banyak/i }));
    await screen.findByText("Es Jeruk");

    expect(screen.getAllByText("Bakso")).toHaveLength(1);
    expect(screen.getAllByText("Es Jeruk")).toHaveLength(1);
  });

  it("AUD-M1/M2/M3/M4/M5: DashboardTab budget thresholds (>=80%, <100% when remaining>0), EmergencyFundCard & SafeToSpendCard masking/validation", async () => {
    const user = userEvent.setup();
    const baseDash: WebDashboardResponse = {
      month: "2026-12",
      wallets: WALLETS,
      totalBalance: 2_000_000,
      cashflow: { totalIncome: 3_000_000, totalExpense: 1_000_000, netCashflow: 2_000_000 },
      comparison: { previousMonth: "2026-11", previousMonthExpense: 1_000_000, expenseChangePercent: 0 },
      dailyBurnRate: 50_000,
      categoryBreakdown: [],
      budgets: [
        {
          id: "b-79",
          category: "Kopi",
          monthlyLimit: 100_000,
          spent: 79_000,
          remaining: 21_000,
          percentage: 79,
          status: "safe",
        },
        {
          id: "b-996",
          category: "Makan",
          monthlyLimit: 1_000_000,
          spent: 996_000,
          remaining: 4_000,
          percentage: 99.6,
          status: "warning",
        },
      ],
    };
    const analytics: DashboardAnalyticsResponse = {
      month: "2026-12",
      trendMode: "6m",
      kpis: {
        totalBalance: 2_000_000,
        monthlyIncome: 3_000_000,
        monthlyExpense: 1_000_000,
        netCashflow: 2_000_000,
        savingsRatePercent: 66.7,
        expenseMomDeltaPercent: 0,
        incomeMomDeltaPercent: 0,
        previousMonth: "2026-11",
        previousMonthExpense: 1_000_000,
        previousMonthIncome: 3_000_000,
        dailyBurnRate: 50_000,
        projectedMonthlyExpense: 1_500_000,
        isCurrentMonth: true,
        elapsedDays: 15,
        totalDaysInMonth: 31,
        activeDebtSummary: {
          totalOwedByMe: 0,
          totalOwedToMe: 0,
          activeCount: 0,
          nearestDueDate: null,
        },
        topBudgetAlerts: [],
      },
      cashflowTrend: [],
      expenseByCategory: { totalExpense: 0, items: [] },
      balanceByWallet: { totalPositiveBalance: 2_000_000, items: [] },
    };

    vi.mocked(api.fetchDashboard).mockResolvedValue(baseDash);
    vi.mocked(api.fetchDashboardAnalytics).mockResolvedValue(analytics);

    render(
      <FinancialDataProvider>
        <DashboardTab
          token="tok"
          onUnauthorized={vi.fn()}
          onGoToChatWithPrompt={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    await user.click(await screen.findByRole("tab", { name: /Budget/i }));
    await screen.findByText("Kopi");
    // 79% must be "Aman" (threshold aligned to >= 80%), NOT "Hampir mentok"
    expect(screen.getByText("Aman")).toBeInTheDocument();
    // 99.6% with remaining > 0 must display "99%" and "Hampir mentok", NOT "100%" / "Lewat batas"
    expect(screen.getByText("99%")).toBeInTheDocument();
    expect(screen.getByText("Hampir mentok")).toBeInTheDocument();
    expect(screen.queryByText("100%")).not.toBeInTheDocument();

    // SafeToSpendCard masks Rp0 when isBalanceHidden is true
    const { container: stsContainer } = render(
      <SafeToSpendCard
        isBalanceHidden
        safeToSpend={{
          isCurrentMonth: true,
          todayWib: "2026-12-15",
          remainingDaysInMonth: 17,
          basis: "operational_balance",
          operationalBalance: 1_000_000,
          emergencyFundBalance: 0,
          totalMonthlyBudget: 0,
          currentMonthOrganicExpense: 0,
          remainingBudget: null,
          committedBillsRemaining: 0,
          committedBillsCount: 0,
          availableFreePool: 1_000_000,
          safeToSpendPerDay: 58_823,
          isOverCommitted: false,
        }}
      />,
    );
    expect(within(stsContainer).queryByText("Rp0")).not.toBeInTheDocument();

    // EmergencyFundCard masks percentage and validates /^\d+$/ on custom target
    const efSummary = {
      emergencyFundBalance: 6_000_000,
      emergencyWalletCount: 1,
      emergencyWalletNames: ["Tabungan"],
      targetMonths: 6,
      monthlyExpenseBaseline: 2_000_000,
      baselineSource: "historical_avg" as const,
      baselineMonthsCount: 3,
      runwayMonths: 3,
      targetAmount: 12_000_000,
      shortfallAmount: 6_000_000,
      progressPercent: 50,
    };
    const { rerender } = render(
      <EmergencyFundCard
        token="tok"
        emergencyFund={efSummary}
        isBalanceHidden
        onUnauthorized={vi.fn()}
        onOpenWalletManager={vi.fn()}
        onTargetUpdated={vi.fn()}
      />,
    );
    expect(screen.getByText("••% dari target")).toBeInTheDocument();
    expect(screen.queryByText("50% dari target")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Target 6 bln/i }));
    const customInput = screen.getByLabelText("Target bulan custom");
    fireEvent.change(customInput, { target: { value: "6abc" } });
    await user.click(screen.getByRole("button", { name: /Simpan/i }));
    expect(api.updateEmergencyFundTarget).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Target harus angka bulat antara 1 sampai 60 bulan/i),
    ).toBeInTheDocument();

    // Prop update syncs local targetInput when editor closes
    await user.click(screen.getByRole("button", { name: /Target 6 bln/i }));
    rerender(
      <EmergencyFundCard
        token="tok"
        emergencyFund={{ ...efSummary, targetMonths: 12 }}
        isBalanceHidden={false}
        onUnauthorized={vi.fn()}
        onOpenWalletManager={vi.fn()}
        onTargetUpdated={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Target 12 bln/i }));
    expect(screen.getByLabelText("Target bulan custom")).toHaveValue(12);
  });

  it("SEC-M4, SEC-M6, SEC-M7, SEC-L5, SEC-H1: Excel formula sanitization, DR UX & _headers CSP contract", async () => {
    const user = userEvent.setup();

    // SEC-M4: Leading whitespace or newline before formula characters must be neutralized
    expect(sanitizeExcelText("  =SUM(A1:A2)")).toBe("'  =SUM(A1:A2)");
    expect(sanitizeExcelText("\n=1+1")).toBe("'\n=1+1");
    expect(sanitizeExcelText("\t+1234")).toBe("'\t+1234");
    expect(sanitizeExcelText(" -cmd|' /C calc'!A0")).toBe("' -cmd|' /C calc'!A0");
    expect(sanitizeExcelText(" @SUM(1,2)")).toBe("' @SUM(1,2)");
    expect(sanitizeExcelText("Kopi Susu")).toBe("Kopi Susu");

    // SEC-M6 + SEC-M7: Whitespace-only passphrase rejected, file input reset on invalid file, 4 diff rows + legacy warning
    const legacySnapshot: BackupSnapshot = {
      schemaVersion: 1,
      exportedAt: "2026-10-01T00:00:00Z",
      userPreferences: { defaultWalletId: null },
      counts: {
        wallets: 1,
        categories: 2,
        paymentAccounts: 0,
        savingsGoals: 0,
        budgets: 0,
        receivables: 1,
        debts: 0,
        transactions: 5,
        debtPayments: 0,
        walletReconciliations: 0,
      },
      data: {
        wallets: [{ id: "w-1", name: "BCA" }],
        categories: [],
        paymentAccounts: [],
        savingsGoals: [],
        budgets: [],
        receivables: [],
        debts: [],
        transactions: [],
        debtPayments: [],
        walletReconciliations: [],
      },
    };
    const encrypted = await encryptBackupSnapshot(
      legacySnapshot,
      "StrongPass#2026",
      { iterations: 100_000, compress: false },
    );

    vi.mocked(api.validateBackupSnapshot).mockResolvedValue({
      valid: true,
      schemaVersion: 1,
      exportedAt: legacySnapshot.exportedAt,
      currentCounts: {
        ...legacySnapshot.counts,
        recurringBills: 2,
        recurringBillPayments: 3,
      },
      backupCounts: legacySnapshot.counts,
      warnings: [],
    });

    render(
      <FinancialDataProvider>
        <BackupRestoreSheet
          isOpen
          onClose={vi.fn()}
          token="tok"
          onUnauthorized={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    // Whitespace-only passphrase of length 8 must keep submit disabled
    await user.type(
      screen.getByLabelText(/Kata Sandi Backup \(min\. 8 karakter\)/i),
      "        ",
    );
    await user.type(
      screen.getByLabelText(/Ulangi Kata Sandi Backup/i),
      "        ",
    );
    await user.type(screen.getByLabelText(/Verifikasi PIN Monetra/i), "123456");
    expect(
      screen.getByRole("button", { name: /Buat & Unduh Backup Terenkripsi/i }),
    ).toBeDisabled();

    // Switch to Restore tab -> upload valid legacy backup -> verify 4 new diff rows + legacy warning
    await user.click(screen.getByRole("tab", { name: /Pulihkan Data/i }));
    const fileInput = screen.getByLabelText(/Pilih File Backup/i) as HTMLInputElement;
    const validFile = new File(
      [JSON.stringify(encrypted)],
      "legacy.monetra-backup",
      { type: "application/octet-stream" },
    );
    Object.defineProperty(validFile, "text", {
      value: () => Promise.resolve(JSON.stringify(encrypted)),
    });
    await user.upload(fileInput, validFile);
    await user.type(
      screen.getByLabelText(/Kata Sandi \/ Kunci Pemulihan/i),
      "StrongPass#2026",
    );
    await user.click(
      screen.getByRole("button", { name: /Buka & Periksa File Backup/i }),
    );

    await screen.findByText("Tagihan Rutin");
    expect(screen.getByText("Riwayat Bayar Tagihan")).toBeInTheDocument();
    expect(screen.getByText("Kategori Kustom")).toBeInTheDocument();
    expect(screen.getByText("Piutang Talangan")).toBeInTheDocument();
    const legacyBanner = screen.getByTestId("restore-legacy-warnings");
    expect(legacyBanner).toHaveTextContent(/pre-040/i);
    expect(legacyBanner).toHaveTextContent(/pre-041/i);

    // SEC-L5: SettingsSheet does NOT close on Escape while BackupRestoreSheet is open
    vi.mocked(api.fetchPaymentAccounts).mockResolvedValue([]);
    const onSettingsClose = vi.fn();
    render(
      <FinancialDataProvider>
        <SettingsSheet
          isOpen
          onClose={onSettingsClose}
          token="tok"
          onUnauthorized={vi.fn()}
          securityStatus={null}
          biometricStatus={null}
          notifPermission="default"
          urgentDebtCount={0}
          isResettingChat={false}
          onOpenBiometric={vi.fn()}
          onOpenChangePin={vi.fn()}
          onOpenChangeEmail={vi.fn()}
          onOpenExportCsv={vi.fn()}
          onRequestNotifications={vi.fn()}
          onConfirmResetChat={vi.fn()}
          onLogout={vi.fn()}
        />
      </FinancialDataProvider>,
    );
    await user.click(screen.getByRole("button", { name: /Backup & Restore Data/i }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onSettingsClose).not.toHaveBeenCalled();

    // SEC-H1: Verify web/public/_headers contains required security headers & PWA-compatible CSP
    const headersPath = path.resolve(process.cwd(), "public/_headers");
    const headersContent = fs.readFileSync(headersPath, "utf8");
    expect(headersContent).toContain("Strict-Transport-Security:");
    expect(headersContent).toContain("X-Frame-Options: DENY");
    expect(headersContent).toContain("X-Content-Type-Options: nosniff");
    expect(headersContent).toContain("Referrer-Policy: no-referrer");
    expect(headersContent).toContain("Content-Security-Policy:");
    expect(headersContent).toContain("worker-src 'self'");
    expect(headersContent).toContain("manifest-src 'self'");
    expect(headersContent).toContain("https://*.supabase.co");
    expect(headersContent).toContain("https://fonts.googleapis.com");
    expect(headersContent).toContain("frame-ancestors 'none'");
  });
});
