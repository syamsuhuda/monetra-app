import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FinancialDataProvider,
  useFinancialData,
} from "../context/FinancialDataContext";
import type {
  RecurringBillItem,
  RecurringBillsListResponse,
  WebTransactionWallet,
} from "../types/chat";
import { RecurringBillsSubTab } from "./RecurringBillsSubTab";

const apiMocks = vi.hoisted(() => ({
  fetchRecurringBills: vi.fn(),
  createRecurringBill: vi.fn(),
  updateRecurringBill: vi.fn(),
  deleteRecurringBill: vi.fn(),
  payRecurringBill: vi.fn(),
  fetchCategories: vi.fn(),
}));

vi.mock("../lib/api", () => {
  class MockApiError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  }
  return {
    ApiError: MockApiError,
    fetchRecurringBills: apiMocks.fetchRecurringBills,
    createRecurringBill: apiMocks.createRecurringBill,
    updateRecurringBill: apiMocks.updateRecurringBill,
    deleteRecurringBill: apiMocks.deleteRecurringBill,
    payRecurringBill: apiMocks.payRecurringBill,
    fetchCategories: apiMocks.fetchCategories,
    toFriendlyErrorMessage: (err: unknown, fallback: string) =>
      err instanceof Error && err.message ? err.message : fallback,
  };
});

const WALLETS: WebTransactionWallet[] = [
  { id: "w-bca", name: "BCA", balance: 2500000 },
  { id: "w-gopay", name: "GoPay", balance: 40000 },
];

function makeBill(overrides: Partial<RecurringBillItem> = {}): RecurringBillItem {
  return {
    id: "bill-spotify",
    userId: "u-1",
    name: "Spotify Premium",
    amount: 55000,
    categoryId: "cat-sub",
    categoryName: "Langganan",
    defaultWalletId: "w-bca",
    defaultWalletName: "BCA",
    intervalMonths: 1,
    dueDay: 15,
    nextDueDate: "2026-05-15",
    reminderDaysBefore: [1, 0],
    isActive: true,
    notes: null,
    daysUntilDue: 1,
    cycleLabel: "Bulanan",
    dueStatusLabel: "Besok",
    createdAt: "2026-04-01T00:00:00.000Z",
    updatedAt: "2026-04-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeListResponse(
  bills: RecurringBillItem[],
): RecurringBillsListResponse {
  const active = bills.filter((b) => b.isActive);
  return {
    bills,
    summary: {
      activeCount: active.length,
      pausedCount: bills.length - active.length,
      dueThisMonthCount: active.length,
      dueThisMonthTotal: active.reduce((s, b) => s + b.amount, 0),
      overdueCount: active.filter((b) => b.daysUntilDue < 0).length,
      dueTodayCount: active.filter((b) => b.daysUntilDue === 0).length,
      urgentCount: active.filter((b) => b.daysUntilDue <= 0).length,
      todayWib: "2026-05-14",
      currentMonthWib: "2026-05",
    },
  };
}

function DataVersionProbe() {
  const { dataVersion } = useFinancialData();
  return <div data-testid="data-version">{dataVersion}</div>;
}

function renderRecurringBillsTab(createSignal = 0) {
  return render(
    <FinancialDataProvider>
      <DataVersionProbe />
      <RecurringBillsSubTab
        token="jwt-token"
        wallets={WALLETS}
        onUnauthorized={vi.fn()}
        createSignal={createSignal}
      />
    </FinancialDataProvider>,
  );
}

describe("RecurringBillsSubTab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.fetchCategories.mockResolvedValue([
      {
        id: "cat-sub",
        name: "Langganan",
        slug: "langganan",
        type: "expense",
        icon: "📺",
        color: "#6366F1",
      },
    ]);
  });

  it("renders active bills, cycle badges, due status, and monthly total summary", async () => {
    apiMocks.fetchRecurringBills.mockResolvedValue(
      makeListResponse([
        makeBill(),
        makeBill({
          id: "bill-vps",
          name: "Sewa VPS",
          amount: 150000,
          intervalMonths: 3,
          cycleLabel: "Per 3 bulan",
          dueStatusLabel: "7 hari lagi",
          daysUntilDue: 7,
          reminderDaysBefore: [7, 1, 0],
        }),
      ]),
    );

    renderRecurringBillsTab();

    expect(await screen.findByText("Spotify Premium")).toBeInTheDocument();
    expect(screen.getByText("Sewa VPS")).toBeInTheDocument();
    expect(screen.getByText("Bulanan")).toBeInTheDocument();
    expect(screen.getByText("Per 3 bulan")).toBeInTheDocument();
    expect(screen.getByText("Besok")).toBeInTheDocument();
    expect(screen.getByText("Rp205.000")).toBeInTheDocument();
  });

  it("auto-syncs anchor dueDay from nextDueDate in Create form and submits custom multi-month bill", async () => {
    apiMocks.fetchRecurringBills.mockResolvedValue(makeListResponse([]));
    apiMocks.createRecurringBill.mockResolvedValue({
      ok: true,
      bill: makeBill({ id: "bill-new", name: "Domain Pribadi", intervalMonths: 12 }),
    });

    const { rerender } = renderRecurringBillsTab(0);
    await screen.findByText("Belum ada tagihan rutin");

    // Inline add buttons are removed; creation is triggered via global FAB signal
    expect(screen.queryByRole("button", { name: /Tambah Tagihan Pertama/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Tambah$/i })).not.toBeInTheDocument();

    rerender(
      <FinancialDataProvider>
        <DataVersionProbe />
        <RecurringBillsSubTab
          token="jwt-token"
          wallets={WALLETS}
          onUnauthorized={vi.fn()}
          createSignal={1}
        />
      </FinancialDataProvider>,
    );

    fireEvent.change(
      screen.getByPlaceholderText(/Spotify, Sewa VPS, Domain/i),
      { target: { value: "Domain Pribadi" } },
    );
    fireEvent.change(screen.getByPlaceholderText("55.000"), {
      target: { value: "215000" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Tahunan" }));

    const dateInput = document.querySelector(
      'input[type="date"]',
    ) as HTMLInputElement;
    expect(dateInput).not.toBeNull();
    fireEvent.change(dateInput, { target: { value: "2026-10-31" } });

    const dueDayInput = document.querySelector(
      'input[type="number"][min="1"][max="31"]',
    ) as HTMLInputElement;
    expect(dueDayInput.value).toBe("31");

    fireEvent.click(screen.getByRole("button", { name: /Simpan Tagihan/i }));

    await waitFor(() => {
      expect(apiMocks.createRecurringBill).toHaveBeenCalledWith(
        "jwt-token",
        expect.objectContaining({
          name: "Domain Pribadi",
          amount: 215000,
          intervalMonths: 12,
          dueDay: 31,
          nextDueDate: "2026-10-31",
          reminderDaysBefore: [7, 1, 0],
        }),
        expect.any(Function),
      );
    });
  });

  it("handles 422 insufficient balance inline in Confirm Pay modal and calls notifyDataChanged on retry success", async () => {
    apiMocks.fetchRecurringBills.mockResolvedValue(
      makeListResponse([makeBill()]),
    );
    apiMocks.payRecurringBill
      .mockRejectedValueOnce(
        new Error(
          "Saldo dompet GoPay tidak cukup (tersedia Rp40.000, kurang Rp15.000).",
        ),
      )
      .mockResolvedValueOnce({
        ok: true,
        payment: {
          paymentId: "pay-1",
          transactionId: "tx-1",
          billId: "bill-spotify",
          billName: "Spotify Premium",
          cycleDueDate: "2026-05-15",
          nextDueDate: "2026-06-15",
          paidDate: "2026-05-14",
          amountPaid: 59000,
          walletId: "w-bca",
          walletName: "BCA",
          walletBalance: 2441000,
          totalBalance: 2481000,
        },
      });

    renderRecurringBillsTab();
    await screen.findByText("Spotify Premium");

    const initialVersion = Number(screen.getByTestId("data-version").textContent);

    fireEvent.click(screen.getByRole("button", { name: /Tandai Dibayar/i }));
    expect(screen.getByText(/Konfirmasi Bayar: Spotify Premium/i)).toBeInTheDocument();

    // Update actual amount to 59000 (actual vs estimated variance)
    const amountInput = screen.getByDisplayValue("55.000");
    fireEvent.change(amountInput, { target: { value: "59000" } });

    // First attempt -> 422 insufficient balance stays inline inside modal
    fireEvent.click(screen.getByRole("button", { name: /Konfirmasi Dibayar/i }));
    expect(
      await screen.findByText(/Saldo dompet GoPay tidak cukup/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/Konfirmasi Bayar: Spotify Premium/i)).toBeInTheDocument();

    // Retry -> succeeds, closes modal, and increments dataVersion via notifyDataChanged
    fireEvent.click(screen.getByRole("button", { name: /Konfirmasi Dibayar/i }));

    await waitFor(() => {
      expect(apiMocks.payRecurringBill).toHaveBeenCalledTimes(2);
      expect(
        screen.queryByText(/Konfirmasi Bayar: Spotify Premium/i),
      ).not.toBeInTheDocument();
      expect(Number(screen.getByTestId("data-version").textContent)).toBeGreaterThan(
        initialVersion,
      );
    });
  });
});
