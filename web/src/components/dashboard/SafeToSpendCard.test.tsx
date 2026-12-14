import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { DashboardSafeToSpendSummary } from "../../types/chat";
import { SafeToSpendCard } from "./SafeToSpendCard";

function makeSafeToSpend(
  overrides: Partial<DashboardSafeToSpendSummary> = {},
): DashboardSafeToSpendSummary {
  return {
    isCurrentMonth: true,
    todayWib: "2026-11-21",
    remainingDaysInMonth: 10,
    basis: "hybrid_budget",
    operationalBalance: 5_000_000,
    emergencyFundBalance: 15_000_000,
    totalMonthlyBudget: 3_000_000,
    currentMonthOrganicExpense: 1_200_000,
    remainingBudget: 1_800_000,
    committedBillsRemaining: 400_000,
    committedBillsCount: 2,
    availableFreePool: 1_400_000,
    safeToSpendPerDay: 140_000,
    isOverCommitted: false,
    ...overrides,
  };
}

describe("SafeToSpendCard", () => {
  it("renders daily allowance, remaining days, natural Indonesian labels (no technical enum leak), and masks when hidden", () => {
    const { container, rerender } = render(
      <SafeToSpendCard safeToSpend={makeSafeToSpend()} isBalanceHidden={false} />,
    );

    expect(screen.getByTestId("safe-to-spend-daily-value")).toHaveTextContent(
      "Rp140.000/hari",
    );
    expect(screen.getByText("Sisa 10 hari")).toBeInTheDocument();
    expect(screen.getByText("Acuan anggaran & saldo harian")).toBeInTheDocument();
    expect(screen.getByText("-Rp400.000")).toBeInTheDocument();

    // Verify zero technical enum leakage into UI
    expect(container.textContent).not.toMatch(/hybrid_budget|operational_balance|baselineSource/i);

    rerender(
      <SafeToSpendCard safeToSpend={makeSafeToSpend()} isBalanceHidden={true} />,
    );
    expect(screen.getByTestId("safe-to-spend-daily-value")).toHaveTextContent(
      "•••••••",
    );
  });

  it("shows gentle warning when isOverCommitted is true and clean info state when viewing past month", () => {
    const { rerender } = render(
      <SafeToSpendCard
        safeToSpend={makeSafeToSpend({
          basis: "operational_balance",
          remainingBudget: null,
          availableFreePool: 0,
          safeToSpendPerDay: 0,
          isOverCommitted: true,
        })}
        isBalanceHidden={false}
      />,
    );

    expect(
      screen.getByTestId("safe-to-spend-overcommitted-alert"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("safe-to-spend-daily-value")).toHaveTextContent(
      "Rp0/hari",
    );

    rerender(
      <SafeToSpendCard
        safeToSpend={makeSafeToSpend({
          isCurrentMonth: false,
          remainingDaysInMonth: 0,
          safeToSpendPerDay: null,
        })}
        isBalanceHidden={false}
      />,
    );
    expect(
      screen.getByText(/hanya ditampilkan untuk bulan berjalan/i),
    ).toBeInTheDocument();
  });
});
