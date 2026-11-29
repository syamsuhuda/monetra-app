import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { DashboardAnalyticsResponse } from "../../types/chat";
import {
  BreakdownDonutChart,
  groupTopFiveWithOthers,
} from "./BreakdownDonutChart";

const SEVEN_CATEGORIES: DashboardAnalyticsResponse["expenseByCategory"] = {
  totalExpense: 2_000_000,
  items: [
    { categoryId: "c1", categoryName: "Makanan & Minuman", amount: 770_000, percent: 38.5, transactionCount: 12 },
    { categoryId: "c2", categoryName: "Transportasi", amount: 400_000, percent: 20, transactionCount: 8 },
    { categoryId: "c3", categoryName: "Tagihan & Utilitas", amount: 300_000, percent: 15, transactionCount: 3 },
    { categoryId: "c4", categoryName: "Belanja & Kebutuhan", amount: 250_000, percent: 12.5, transactionCount: 4 },
    { categoryId: "c5", categoryName: "Hiburan & Langganan", amount: 150_000, percent: 7.5, transactionCount: 2 },
    { categoryId: "c6", categoryName: "Kesehatan", amount: 80_000, percent: 4, transactionCount: 1 },
    { categoryId: "c7", categoryName: "Pendidikan", amount: 50_000, percent: 2.5, transactionCount: 1 },
  ],
};

const WALLETS_DATA: DashboardAnalyticsResponse["balanceByWallet"] = {
  totalPositiveBalance: 5_000_000,
  items: [
    { walletId: "w-bca", walletName: "BCA", balance: 4_000_000, percent: 80 },
    { walletId: "w-tunai", walletName: "Tunai", balance: 1_000_000, percent: 20 },
  ],
};

describe("BreakdownDonutChart", () => {
  it("groups >5 categories into Top 5 + 1 'Lainnya' segment accurately", () => {
    const grouped = groupTopFiveWithOthers(
      SEVEN_CATEGORIES.items.map((c) => ({
        id: c.categoryId,
        name: c.categoryName,
        amount: c.amount,
        percent: c.percent,
        transactionCount: c.transactionCount,
      })),
      SEVEN_CATEGORIES.totalExpense,
    );

    expect(grouped).toHaveLength(6);
    expect(grouped.slice(0, 5).map((s) => s.name)).toEqual([
      "Makanan & Minuman",
      "Transportasi",
      "Tagihan & Utilitas",
      "Belanja & Kebutuhan",
      "Hiburan & Langganan",
    ]);
    expect(grouped[5]).toMatchObject({
      id: "__others__",
      name: "Lainnya",
      amount: 130_000,
      percent: 6.5,
      transactionCount: 2,
    });
  });

  it("renders Top 5 + Lainnya legend, highlights selected item in center label, and switches between Pengeluaran and Saldo Dompet", async () => {
    const user = userEvent.setup();

    render(
      <BreakdownDonutChart
        expenseByCategory={SEVEN_CATEGORIES}
        balanceByWallet={WALLETS_DATA}
        monthLabel="November 2026"
      />,
    );

    const legendItems = screen.getAllByRole("listitem");
    expect(legendItems).toHaveLength(6);
    expect(screen.getByText("Lainnya")).toBeInTheDocument();
    expect(screen.getByText("38,5%")).toBeInTheDocument();

    // Default center shows total expense
    const center = screen.getByTestId("donut-center-label");
    expect(within(center).getByText("Total Keluar")).toBeInTheDocument();
    expect(within(center).getByText("Rp2.000.000")).toBeInTheDocument();

    // Tapping a legend row focuses that category in the donut center
    await user.click(legendItems[0]);
    expect(legendItems[0]).toHaveAttribute("aria-pressed", "true");
    expect(within(center).getByText("Makanan & Minuman")).toBeInTheDocument();
    expect(within(center).getByText("Rp770.000")).toBeInTheDocument();

    // Switch mode to Saldo Dompet
    const walletBtn = screen.getByRole("button", { name: "Saldo Dompet" });
    await user.click(walletBtn);
    expect(walletBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Distribusi Dompet")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(within(center).getByText("Saldo Positif")).toBeInTheDocument();
    expect(within(center).getByText("Rp5.000.000")).toBeInTheDocument();
  });

  it("renders clean empty state for both Pengeluaran and Saldo Dompet modes", async () => {
    const user = userEvent.setup();

    render(
      <BreakdownDonutChart
        expenseByCategory={{ totalExpense: 0, items: [] }}
        balanceByWallet={{ totalPositiveBalance: 0, items: [] }}
        monthLabel="November 2026"
      />,
    );

    expect(
      screen.getByText("Belum ada pengeluaran tercatat di November 2026."),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Saldo Dompet" }));
    expect(
      screen.getByText("Belum ada dompet dengan saldo positif."),
    ).toBeInTheDocument();
  });
});
