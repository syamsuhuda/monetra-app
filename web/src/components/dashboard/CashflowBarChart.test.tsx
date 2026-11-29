import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { formatCompactIdrAxis } from "../../lib/currency";
import type { DashboardCashflowTrendPoint } from "../../types/chat";
import { CashflowBarChart } from "./CashflowBarChart";

const SAMPLE_6M: DashboardCashflowTrendPoint[] = [
  { label: "Jun", monthKey: "2026-06", income: 4_000_000, expense: 2_500_000, net: 1_500_000 },
  { label: "Jul", monthKey: "2026-07", income: 4_500_000, expense: 3_000_000, net: 1_500_000 },
  { label: "Agu", monthKey: "2026-08", income: 0, expense: 500_000, net: -500_000 },
  { label: "Sep", monthKey: "2026-09", income: 5_000_000, expense: 2_000_000, net: 3_000_000 },
  { label: "Okt", monthKey: "2026-10", income: 4_200_000, expense: 2_800_000, net: 1_400_000 },
  { label: "Nov", monthKey: "2026-11", income: 5_500_000, expense: 1_800_000, net: 3_700_000 },
];

describe("CashflowBarChart", () => {
  it("formats compact Indonesian Y-axis labels accurately", () => {
    expect(formatCompactIdrAxis(0)).toBe("0");
    expect(formatCompactIdrAxis(500_000)).toBe("500rb");
    expect(formatCompactIdrAxis(2_000_000)).toBe("2jt");
    expect(formatCompactIdrAxis(1_500_000)).toBe("1,5jt");
    expect(formatCompactIdrAxis(10_000_000)).toBe("10jt");
  });

  it("renders bar chart with normal data and switches between 6 Bulan and 7 Hari toggles", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    render(
      <CashflowBarChart
        data={SAMPLE_6M}
        trendMode="6m"
        onTrendModeChange={onChange}
      />,
    );

    expect(screen.getByText("Tren Arus Kas")).toBeInTheDocument();
    const btn6m = screen.getByRole("button", { name: "6 Bulan" });
    const btn7d = screen.getByRole("button", { name: "7 Hari" });

    expect(btn6m).toHaveAttribute("aria-pressed", "true");
    expect(btn7d).toHaveAttribute("aria-pressed", "false");

    await user.click(btn7d);
    expect(onChange).toHaveBeenCalledWith("7d");
  });

  it("renders friendly empty state when all trend values are zero", () => {
    const emptyData: DashboardCashflowTrendPoint[] = [
      { label: "Jun", monthKey: "2026-06", income: 0, expense: 0, net: 0 },
      { label: "Jul", monthKey: "2026-07", income: 0, expense: 0, net: 0 },
    ];

    render(
      <CashflowBarChart
        data={emptyData}
        trendMode="6m"
        onTrendModeChange={vi.fn()}
      />,
    );

    expect(
      screen.getByText("Belum ada data arus kas pada periode ini"),
    ).toBeInTheDocument();
  });

  it("renders loading skeleton while loading with no data yet", () => {
    render(
      <CashflowBarChart
        data={[]}
        trendMode="6m"
        onTrendModeChange={vi.fn()}
        isLoading
      />,
    );

    expect(screen.getByTestId("cashflow-chart-skeleton")).toBeInTheDocument();
  });
});
