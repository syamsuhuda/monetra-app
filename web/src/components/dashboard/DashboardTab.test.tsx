import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FinancialDataProvider } from "../../context/FinancialDataContext";
import * as api from "../../lib/api";
import type {
  DashboardAnalyticsResponse,
  WebDashboardResponse,
} from "../../types/chat";
import { DashboardTab } from "../DashboardTab";

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>(
    "../../lib/api",
  );
  return {
    ...actual,
    fetchDashboard: vi.fn(),
    fetchDashboardAnalytics: vi.fn(),
  };
});

function makeBaseDashboard(month: string, totalBalance: number): WebDashboardResponse {
  return {
    month,
    wallets: [
      { id: "w-bca", name: "BCA", balance: totalBalance - 500_000 },
      { id: "w-tunai", name: "Tunai", balance: 500_000 },
    ],
    totalBalance,
    netWorth: {
      liquidBalance: totalBalance,
      totalReceivable: 600_000,
      totalPayable: 750_000,
      netWorth: totalBalance + 600_000 - 750_000,
    },
    cashflow: {
      totalIncome: 5_000_000,
      totalExpense: 1_650_000,
      netCashflow: 3_350_000,
    },
    comparison: {
      previousMonth: "2026-10",
      previousMonthExpense: 2_000_000,
      expenseChangePercent: -17.5,
    },
    dailyBurnRate: 110_000,
    categoryBreakdown: [
      { category: "Makanan & Minuman", amount: 1_200_000, percentage: 72.7 },
    ],
    budgets: [
      {
        id: "b-1",
        category: "Makanan & Minuman",
        monthlyLimit: 1_000_000,
        spent: 1_200_000,
        remaining: -200_000,
        percentage: 120,
        status: "exceeded",
      },
      {
        id: "b-2",
        category: "Transportasi",
        monthlyLimit: 500_000,
        spent: 450_000,
        remaining: 50_000,
        percentage: 90,
        status: "warning",
      },
    ],
  };
}

function makeAnalytics(
  month: string,
  overrides: Partial<DashboardAnalyticsResponse["kpis"]> = {},
): DashboardAnalyticsResponse {
  return {
    month,
    trendMode: "6m",
    kpis: {
      totalBalance: 5_000_000,
      monthlyIncome: 5_000_000,
      monthlyExpense: 1_650_000,
      netCashflow: 3_350_000,
      savingsRatePercent: 67,
      expenseMomDeltaPercent: -17.5,
      incomeMomDeltaPercent: 25,
      previousMonth: "2026-10",
      previousMonthExpense: 2_000_000,
      previousMonthIncome: 4_000_000,
      dailyBurnRate: 110_000,
      projectedMonthlyExpense: 3_300_000,
      isCurrentMonth: true,
      elapsedDays: 15,
      totalDaysInMonth: 30,
      activeDebtSummary: {
        totalOwedByMe: 750_000,
        totalOwedToMe: 600_000,
        activeCount: 2,
        nearestDueDate: "2026-11-26",
      },
      topBudgetAlerts: [
        {
          id: "b-1",
          categoryName: "Makanan & Minuman",
          spent: 1_200_000,
          limit: 1_000_000,
          usagePercent: 120,
          status: "over",
        },
      ],
      ...overrides,
    },
    cashflowTrend: [
      { label: "Jun", monthKey: "2026-06", income: 4_000_000, expense: 2_000_000, net: 2_000_000 },
      { label: "Jul", monthKey: "2026-07", income: 4_200_000, expense: 2_100_000, net: 2_100_000 },
      { label: "Agu", monthKey: "2026-08", income: 4_500_000, expense: 2_200_000, net: 2_300_000 },
      { label: "Sep", monthKey: "2026-09", income: 4_100_000, expense: 1_900_000, net: 2_200_000 },
      { label: "Okt", monthKey: "2026-10", income: 4_000_000, expense: 2_000_000, net: 2_000_000 },
      { label: "Nov", monthKey: "2026-11", income: 5_000_000, expense: 1_650_000, net: 3_350_000 },
    ],
    expenseByCategory: {
      totalExpense: 1_650_000,
      items: [
        { categoryId: "c-makan", categoryName: "Makanan & Minuman", amount: 1_200_000, percent: 72.7, transactionCount: 6 },
        { categoryId: "c-transport", categoryName: "Transportasi", amount: 450_000, percent: 27.3, transactionCount: 4 },
      ],
    },
    balanceByWallet: {
      totalPositiveBalance: 5_000_000,
      items: [
        { walletId: "w-bca", walletName: "BCA", balance: 4_500_000, percent: 90 },
        { walletId: "w-tunai", walletName: "Tunai", balance: 500_000, percent: 10 },
      ],
    },
  };
}

describe("DashboardTab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders Financial Pulse KPIs (MoM badges, savings rate, burn rate & projection, active debt card, and budgets)", async () => {
    const onGoToDebts = vi.fn();
    vi.mocked(api.fetchDashboard).mockResolvedValue(
      makeBaseDashboard("2026-11", 5_000_000),
    );
    vi.mocked(api.fetchDashboardAnalytics).mockResolvedValue(
      makeAnalytics("2026-11"),
    );

    const user = userEvent.setup();

    render(
      <FinancialDataProvider>
        <DashboardTab
          token="test-token"
          onUnauthorized={vi.fn()}
          onGoToChatWithPrompt={vi.fn()}
          onGoToDebts={onGoToDebts}
        />
      </FinancialDataProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("savings-rate-badge")).toHaveTextContent(
        "Hemat 67%",
      );
    });

    expect(screen.getByTestId("income-mom-badge")).toHaveTextContent(
      "↑ 25% vs bln lalu",
    );
    expect(screen.getByTestId("expense-mom-badge")).toHaveTextContent(
      "↓ 17,5% vs bln lalu",
    );
    expect(screen.getByTestId("net-cashflow-value")).toHaveTextContent(
      "+Rp3.350.000",
    );
    expect(screen.getByTestId("burn-rate-value")).toHaveTextContent(
      "Rp110.000/hari",
    );
    expect(screen.getByTestId("projected-expense-value")).toHaveTextContent(
      "Est. akhir bln: Rp3.300.000",
    );

    // Compact debt card navigates to debts tab when clicked
    const debtCard = screen.getByTestId("debt-summary-card");
    expect(debtCard).toHaveTextContent("Rp750.000");
    expect(debtCard).toHaveTextContent("Rp600.000");
    expect(debtCard).toHaveTextContent("Jatuh tempo terdekat: 26 Nov 2026");

    await user.click(debtCard);
    expect(onGoToDebts).toHaveBeenCalledTimes(1);
  });

  it("prevents race conditions (AUD-06) when switching months rapidly by discarding stale out-of-order responses", async () => {
    let resolveSlowPrevMonth!: (value: DashboardAnalyticsResponse) => void;
    const slowPrevPromise = new Promise<DashboardAnalyticsResponse>((resolve) => {
      resolveSlowPrevMonth = resolve;
    });

    vi.mocked(api.fetchDashboard).mockImplementation(async (_token, month) =>
      makeBaseDashboard(month, 5_000_000),
    );

    let analyticsCallCount = 0;
    vi.mocked(api.fetchDashboardAnalytics).mockImplementation(
      async (_token, { month }) => {
        analyticsCallCount += 1;
        if (analyticsCallCount === 1) {
          return makeAnalytics(month, { netCashflow: 3_350_000, savingsRatePercent: 67 });
        }
        if (analyticsCallCount === 2) {
          // First click (< previous month): resolves SLOWLY with stale data
          return slowPrevPromise;
        }
        // Second click (< two months ago): resolves FAST with newest selected month
        return makeAnalytics(month, {
          netCashflow: 999_000,
          savingsRatePercent: 42,
        });
      },
    );

    const user = userEvent.setup();

    render(
      <FinancialDataProvider>
        <DashboardTab
          token="test-token"
          onUnauthorized={vi.fn()}
          onGoToChatWithPrompt={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("savings-rate-badge")).toHaveTextContent(
        "Hemat 67%",
      );
    });

    const prevMonthBtn = screen.getByRole("button", {
      name: "Bulan sebelumnya",
    });

    // Click previous month twice rapidly
    await user.click(prevMonthBtn);
    await user.click(prevMonthBtn);

    // Wait for the latest (3rd) request to render
    await waitFor(() => {
      expect(screen.getByTestId("savings-rate-badge")).toHaveTextContent(
        "Hemat 42%",
      );
      expect(screen.getByTestId("net-cashflow-value")).toHaveTextContent(
        "+Rp999.000",
      );
    });

    // Now resolve the stale 2nd request AFTER the 3rd request already rendered
    resolveSlowPrevMonth(
      makeAnalytics("2026-10", {
        netCashflow: 111_111,
        savingsRatePercent: 11,
      }),
    );

    // Flush microtasks and assert the stale response was strictly ignored
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId("savings-rate-badge")).toHaveTextContent(
      "Hemat 42%",
    );
    expect(screen.getByTestId("net-cashflow-value")).toHaveTextContent(
      "+Rp999.000",
    );
  });

  it("places ISI DOMPETMU directly below Total Uang di Dompet and before Arus Kas Bersih, and masks wallet balances when privacy eye is toggled", async () => {
    vi.mocked(api.fetchDashboard).mockResolvedValue(
      makeBaseDashboard("2026-11", 5_000_000),
    );
    vi.mocked(api.fetchDashboardAnalytics).mockResolvedValue(
      makeAnalytics("2026-11"),
    );

    const user = userEvent.setup();
    render(
      <FinancialDataProvider>
        <DashboardTab
          token="test-token"
          onUnauthorized={vi.fn()}
          onGoToChatWithPrompt={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    const heroTitle = await screen.findByText("Total Uang di Dompet");
    const walletSection = await screen.findByTestId("wallet-strip-section");
    const pulseSection = screen.getByLabelText("Ringkasan Kesehatan Keuangan");

    // Verify DOM order: Total Uang di Dompet -> ISI DOMPETMU -> Ringkasan Kesehatan Keuangan
    expect(
      heroTitle.compareDocumentPosition(walletSection) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      walletSection.compareDocumentPosition(pulseSection) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Verify wallet balance is visible initially, then masked when eye toggle is clicked
    expect(screen.getByTestId("wallet-card-balance-w-bca")).toHaveTextContent(
      "Rp4.500.000",
    );
    await user.click(screen.getByRole("button", { name: "Sembunyikan saldo" }));
    expect(screen.getByTestId("wallet-card-balance-w-bca")).toHaveTextContent(
      "•••••••",
    );
  });

  it("renders SafeToSpendCard and EmergencyFundCard directly below Ringkasan Kesehatan Keuangan", async () => {
    vi.mocked(api.fetchDashboard).mockResolvedValue(
      makeBaseDashboard("2026-11", 5_000_000),
    );
    vi.mocked(api.fetchDashboardAnalytics).mockResolvedValue({
      ...makeAnalytics("2026-11"),
      safeToSpend: {
        isCurrentMonth: true,
        todayWib: "2026-11-15",
        remainingDaysInMonth: 16,
        basis: "hybrid_budget",
        operationalBalance: 5_000_000,
        emergencyFundBalance: 0,
        totalMonthlyBudget: 2_900_000,
        currentMonthOrganicExpense: 1_650_000,
        remainingBudget: 1_250_000,
        committedBillsRemaining: 50_000,
        committedBillsCount: 1,
        availableFreePool: 1_200_000,
        safeToSpendPerDay: 75_000,
        isOverCommitted: false,
      },
      emergencyFund: {
        emergencyFundBalance: 0,
        emergencyWalletCount: 0,
        emergencyWalletNames: [],
        targetMonths: 6,
        monthlyExpenseBaseline: 2_000_000,
        baselineSource: "historical_avg",
        baselineMonthsCount: 3,
        runwayMonths: 0,
        targetAmount: 12_000_000,
        shortfallAmount: 12_000_000,
        progressPercent: 0,
      },
    });

    render(
      <FinancialDataProvider>
        <DashboardTab
          token="test-token"
          onUnauthorized={vi.fn()}
          onGoToChatWithPrompt={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    const pulseSection = await screen.findByLabelText(
      "Ringkasan Kesehatan Keuangan",
    );
    const stsCard = await screen.findByTestId("safe-to-spend-card");
    const efCard = await screen.findByTestId("emergency-fund-card");

    expect(
      pulseSection.compareDocumentPosition(stsCard) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      stsCard.compareDocumentPosition(efCard) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByTestId("safe-to-spend-daily-value")).toHaveTextContent(
      "Rp75.000/hari",
    );
  });

  it("renders Darurat tag on emergency wallets, opens PeriodPickerSheet from Period Pill and closes on Escape", async () => {
    const base = makeBaseDashboard("2026-11", 5_000_000);
    base.wallets = [
      { id: "w-bca", name: "BCA", balance: 3_000_000, isDefault: true },
      { id: "w-rdpu", name: "RDPU", balance: 2_000_000, isEmergencyFund: true },
    ];
    vi.mocked(api.fetchDashboard).mockResolvedValue(base);
    vi.mocked(api.fetchDashboardAnalytics).mockResolvedValue(
      makeAnalytics("2026-11"),
    );

    const user = userEvent.setup();
    render(
      <FinancialDataProvider>
        <DashboardTab
          token="test-token"
          onUnauthorized={vi.fn()}
          onGoToChatWithPrompt={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    const walletStrip = await screen.findByTestId("wallet-strip-section");
    expect(walletStrip).toHaveTextContent("Darurat");
    expect(walletStrip).toHaveTextContent("Utama");
    expect(
      screen.getByRole("button", { name: "Kelola dompet" }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Pilih bulan dan tahun" }));
    expect(
      screen.getByRole("dialog", { name: "Pilih periode" }),
    ).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("dialog", { name: "Pilih periode" }),
    ).not.toBeInTheDocument();
  });

  it("sorts positive wallets first (max 4 + Lihat semua), removes inline Catat action, and switches unified Analytics tabs", async () => {
    const base = makeBaseDashboard("2026-11", 5_000_000);
    base.wallets = [
      { id: "w-zero-1", name: "OVO", balance: 0 },
      { id: "w-zero-2", name: "ShopeePay", balance: 0 },
      { id: "w-bca", name: "BCA", balance: 3_500_000, isDefault: true },
      { id: "w-gopay", name: "GoPay", balance: 1_000_000 },
      { id: "w-tunai", name: "Tunai", balance: 500_000 },
    ];
    vi.mocked(api.fetchDashboard).mockResolvedValue(base);
    vi.mocked(api.fetchDashboardAnalytics).mockResolvedValue(
      makeAnalytics("2026-11"),
    );

    const user = userEvent.setup();
    render(
      <FinancialDataProvider>
        <DashboardTab
          token="test-token"
          onUnauthorized={vi.fn()}
          onGoToChatWithPrompt={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    const walletStrip = await screen.findByTestId("wallet-strip-section");
    expect(screen.queryByTestId("quick-action-add")).not.toBeInTheDocument();
    expect(screen.getByTestId("view-all-wallets-btn")).toHaveTextContent(
      "Lihat semua (5)",
    );

    // Positive wallets appear before zero-balance wallets, capped at 4 cards
    const bcaEl = screen.getByTestId("wallet-card-balance-w-bca");
    const gopayEl = screen.getByTestId("wallet-card-balance-w-gopay");
    expect(
      bcaEl.compareDocumentPosition(gopayEl) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(walletStrip.querySelectorAll("[data-testid^='wallet-card-balance-']")).toHaveLength(4);

    // Unified Analytics mobile tab switcher switches cleanly between Tren, Pengeluaran, and Dompet
    const expenseTab = screen.getByRole("tab", { name: "Pengeluaran" });
    await user.click(expenseTab);
    expect(expenseTab).toHaveAttribute("aria-selected", "true");

    const walletTab = screen.getByRole("tab", { name: "Dompet" });
    await user.click(walletTab);
    expect(walletTab).toHaveAttribute("aria-selected", "true");
  });
});
