import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../../lib/api";
import type { DashboardEmergencyFundSummary } from "../../types/chat";
import { EmergencyFundCard } from "./EmergencyFundCard";

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>(
    "../../lib/api",
  );
  return {
    ...actual,
    updateEmergencyFundTarget: vi.fn(),
  };
});

function makeEf(
  overrides: Partial<DashboardEmergencyFundSummary> = {},
): DashboardEmergencyFundSummary {
  return {
    emergencyFundBalance: 12_600_000,
    emergencyWalletCount: 1,
    emergencyWalletNames: ["RDPU"],
    targetMonths: 6,
    monthlyExpenseBaseline: 3_000_000,
    baselineSource: "historical_avg",
    baselineMonthsCount: 4,
    runwayMonths: 4.2,
    targetAmount: 18_000_000,
    shortfallAmount: 5_400_000,
    progressPercent: 70,
    ...overrides,
  };
}

describe("EmergencyFundCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders friendly empty state with quick button to WalletManager when emergencyWalletCount is 0", async () => {
    const onOpenWalletManager = vi.fn();
    const user = userEvent.setup();

    render(
      <EmergencyFundCard
        token="jwt"
        emergencyFund={makeEf({
          emergencyFundBalance: 0,
          emergencyWalletCount: 0,
          emergencyWalletNames: [],
        })}
        isBalanceHidden={false}
        onUnauthorized={vi.fn()}
        onOpenWalletManager={onOpenWalletManager}
        onTargetUpdated={vi.fn()}
      />,
    );

    expect(
      screen.getByText(/Belum ada dompet yang ditandai sebagai Dana Darurat/i),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: /Atur di Kelola Dompet/i }),
    );
    expect(onOpenWalletManager).toHaveBeenCalledTimes(1);
  });

  it("displays Indonesian runway, baseline source, shortfall, and saves inline targetMonths update", async () => {
    vi.mocked(api.updateEmergencyFundTarget).mockResolvedValue({
      ok: true,
      targetMonths: 12,
    });
    const onTargetUpdated = vi.fn();
    const user = userEvent.setup();

    const { container } = render(
      <EmergencyFundCard
        token="jwt"
        emergencyFund={makeEf()}
        isBalanceHidden={false}
        onUnauthorized={vi.fn()}
        onOpenWalletManager={vi.fn()}
        onTargetUpdated={onTargetUpdated}
      />,
    );

    expect(screen.getByTestId("emergency-fund-runway-value")).toHaveTextContent(
      "4,2 bulan",
    );
    expect(screen.getByText("Rata-rata 4 bulan terakhir")).toBeInTheDocument();
    expect(screen.getByText("Rp5.400.000")).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/historical_avg|monthly_budget|baselineSource/i);

    await user.click(screen.getByRole("button", { name: /Target 6 bln/i }));
    await user.click(screen.getByRole("button", { name: "12 bulan" }));

    await waitFor(() => {
      expect(api.updateEmergencyFundTarget).toHaveBeenCalledWith(
        "jwt",
        12,
        expect.any(Function),
      );
      expect(onTargetUpdated).toHaveBeenCalledTimes(1);
    });
  });

  it("handles baselineSource='none' cleanly without Infinity or NaN", () => {
    const { container } = render(
      <EmergencyFundCard
        token="jwt"
        emergencyFund={makeEf({
          monthlyExpenseBaseline: 0,
          baselineSource: "none",
          baselineMonthsCount: 0,
          runwayMonths: null,
          targetAmount: 0,
          shortfallAmount: 0,
          progressPercent: 0,
        })}
        isBalanceHidden={false}
        onUnauthorized={vi.fn()}
        onOpenWalletManager={vi.fn()}
        onTargetUpdated={vi.fn()}
      />,
    );

    expect(screen.getByTestId("emergency-fund-runway-value")).toHaveTextContent(
      "Belum terhitung",
    );
    expect(container.textContent).not.toMatch(/\b(Infinity|NaN)\b/);
  });
});
