import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FinancialDataProvider,
  useFinancialData,
} from "../context/FinancialDataContext";
import type {
  DebtItem,
  DebtListResponse,
  WebTransactionWallet,
} from "../types/chat";
import { DebtsSubTab } from "./DebtsSubTab";

const apiMocks = vi.hoisted(() => ({
  fetchDebts: vi.fn(),
  createDebt: vi.fn(),
  updateDebt: vi.fn(),
  deleteDebt: vi.fn(),
  recordDebtPayment: vi.fn(),
  fetchPaymentAccounts: vi.fn(),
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
    fetchDebts: apiMocks.fetchDebts,
    createDebt: apiMocks.createDebt,
    updateDebt: apiMocks.updateDebt,
    deleteDebt: apiMocks.deleteDebt,
    recordDebtPayment: apiMocks.recordDebtPayment,
    fetchPaymentAccounts: apiMocks.fetchPaymentAccounts,
    toFriendlyErrorMessage: (err: unknown, fallback: string) =>
      err instanceof Error && err.message ? err.message : fallback,
  };
});

const WALLETS: WebTransactionWallet[] = [
  { id: "w-bca", name: "BCA", balance: 2500000 },
  { id: "w-gopay", name: "GoPay", balance: 450000 },
];

function makeDebt(overrides: Partial<DebtItem> = {}): DebtItem {
  return {
    id: "debt-1",
    direction: "payable",
    counterpartyName: "Wisnu",
    totalAmount: 200000,
    paidAmount: 50000,
    remainingAmount: 150000,
    dueDate: null,
    lastRemindedDate: null,
    note: "Talangan bensin",
    status: "partial",
    sourceWalletId: null,
    affectsWallet: false,
    createdAt: "2026-04-01T10:00:00.000Z",
    updatedAt: "2026-04-01T10:00:00.000Z",
    payments: [],
    ...overrides,
  };
}

function makeResponse(debts: DebtItem[]): DebtListResponse {
  const payable = debts.filter((d) => d.direction === "payable" && d.status !== "paid");
  const receivable = debts.filter((d) => d.direction === "receivable" && d.status !== "paid");
  return {
    debts,
    summary: {
      totalPayableRemaining: payable.reduce((s, d) => s + d.remainingAmount, 0),
      totalReceivableRemaining: receivable.reduce((s, d) => s + d.remainingAmount, 0),
      activePayableCount: payable.length,
      activeReceivableCount: receivable.length,
    },
  };
}

function renderDebtsTab() {
  return render(
    <FinancialDataProvider>
      <DebtsSubTab
        token="jwt-token"
        wallets={WALLETS}
        onUnauthorized={vi.fn()}
      />
    </FinancialDataProvider>,
  );
}

describe("DebtsSubTab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.fetchPaymentAccounts.mockResolvedValue([]);
  });

  it("discards stale out-of-order fetchDebts responses when switching filters rapidly (AUD-06)", async () => {
    const resolvers: Array<(res: DebtListResponse) => void> = [];
    apiMocks.fetchDebts.mockImplementation(
      () =>
        new Promise<DebtListResponse>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    renderDebtsTab();

    // Request 1: initial "all"
    expect(apiMocks.fetchDebts).toHaveBeenCalledTimes(1);

    // Switch quickly to "Utangku" (Request 2) then "Dipinjam Teman" (Request 3)
    fireEvent.click(screen.getByRole("button", { name: "Utangku" }));
    fireEvent.click(screen.getByRole("button", { name: "Dipinjam Teman" }));
    expect(apiMocks.fetchDebts).toHaveBeenCalledTimes(3);
    expect(apiMocks.fetchDebts).toHaveBeenNthCalledWith(
      3,
      "jwt-token",
      { direction: "receivable", status: "active" },
      expect.any(Function),
    );

    // Resolve the LATEST request (Request 3) FIRST
    await act(async () => {
      resolvers[2](
        makeResponse([
          makeDebt({
            id: "debt-r",
            direction: "receivable",
            counterpartyName: "Rani Piutang",
            totalAmount: 100000,
            paidAmount: 0,
            remainingAmount: 100000,
          }),
        ]),
      );
    });

    expect(await screen.findByText("Rani Piutang")).toBeInTheDocument();

    // Now the STALE Request 1 & Request 2 arrive LATE — they MUST NOT overwrite "Rani Piutang"
    await act(async () => {
      resolvers[0](
        makeResponse([
          makeDebt({
            id: "debt-stale-all",
            direction: "payable",
            counterpartyName: "Stale All Response",
          }),
        ]),
      );
      resolvers[1](
        makeResponse([
          makeDebt({
            id: "debt-stale-payable",
            direction: "payable",
            counterpartyName: "Stale Payable Response",
          }),
        ]),
      );
    });

    expect(screen.getByText("Rani Piutang")).toBeInTheDocument();
    expect(screen.queryByText("Stale All Response")).not.toBeInTheDocument();
    expect(screen.queryByText("Stale Payable Response")).not.toBeInTheDocument();
  });

  it("renders summary cards, progress percentage, and opens WhatsApp reminder sheet for receivable debts", async () => {
    const receivableDebt = makeDebt({
      id: "debt-budi",
      direction: "receivable",
      counterpartyName: "Budi Santoso",
      totalAmount: 120000,
      paidAmount: 30000,
      remainingAmount: 90000,
      note: "Split bill kopi",
    });

    apiMocks.fetchDebts.mockResolvedValue(makeResponse([receivableDebt]));

    renderDebtsTab();

    expect(await screen.findByText("Budi Santoso")).toBeInTheDocument();
    expect(screen.getByText("Uangku di Teman (1)")).toBeInTheDocument();
    expect(screen.getByText("25%")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Tagih WA" }));

    expect(
      await screen.findByText("Tagih Budi Santoso via WA"),
    ).toBeInTheDocument();
  });

  it("validates DebtFormSheet fields and submits createDebt with selected wallet when affectsWallet is active", async () => {
    const user = userEvent.setup();
    apiMocks.fetchDebts.mockResolvedValue(makeResponse([]));
    apiMocks.createDebt.mockResolvedValue({});

    const { rerender } = renderDebtsTab();

    expect(
      await screen.findByText("Belum ada catatan pinjaman"),
    ).toBeInTheDocument();

    // Inline Catat button is removed; creation is triggered via global FAB signal
    expect(screen.queryByRole("button", { name: /^Catat$/i })).not.toBeInTheDocument();

    rerender(
      <FinancialDataProvider>
        <DebtsSubTab
          token="jwt-token"
          wallets={WALLETS}
          onUnauthorized={vi.fn()}
          createSignal={1}
        />
      </FinancialDataProvider>,
    );

    // Empty submit shows name validation error
    await user.click(screen.getByRole("button", { name: "Simpan" }));
    expect(screen.getByText("Nama teman wajib diisi.")).toBeInTheDocument();

    // Fill name but leave amount empty -> amount validation error
    const nameInput = screen.getByPlaceholderText("Contoh: Wisnu");
    await user.type(nameInput, "Dimas");
    await user.click(screen.getByRole("button", { name: "Simpan" }));
    expect(screen.getByText("Nominal harus lebih dari 0.")).toBeInTheDocument();

    // Switch to receivable -> auto-checks "Kurangi saldo dompet sekarang", requiring wallet choice
    await user.click(
      screen.getByRole("button", { name: "Teman Pinjam (Uangku di Teman)" }),
    );
    const amountInput = screen.getByRole("spinbutton");
    await user.type(amountInput, "75000");

    // Submit button disabled until wallet is chosen
    expect(screen.getByRole("button", { name: "Simpan" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: /BCA/ }));
    expect(screen.getByRole("button", { name: "Simpan" })).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Simpan" }));

    await waitFor(() => {
      expect(apiMocks.createDebt).toHaveBeenCalledWith(
        "jwt-token",
        {
          direction: "receivable",
          counterpartyName: "Dimas",
          totalAmount: 75000,
          dueDate: null,
          note: null,
          affectsWallet: true,
          walletId: "w-bca",
        },
        expect.any(Function),
        expect.any(String),
      );
    });
  });

  it("masks summary and individual debt amounts when isBalanceHidden is toggled on via FinancialDataContext", async () => {
    apiMocks.fetchDebts.mockResolvedValue(
      makeResponse([
        makeDebt({
          id: "debt-priv-1",
          direction: "payable",
          counterpartyName: "Wisnu",
          totalAmount: 200000,
          paidAmount: 50000,
          remainingAmount: 150000,
        }),
      ]),
    );

    function PrivacyToggleHarness() {
      const { toggleBalanceHidden } = useFinancialData();
      return (
        <button type="button" onClick={toggleBalanceHidden}>
          Toggle Privasi Utang
        </button>
      );
    }

    render(
      <FinancialDataProvider>
        <PrivacyToggleHarness />
        <DebtsSubTab
          token="jwt-token"
          wallets={WALLETS}
          onUnauthorized={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    expect(await screen.findByTestId("debts-summary-payable")).toHaveTextContent(
      "Rp150.000",
    );
    expect(screen.getByTestId("debt-remaining-debt-priv-1")).toHaveTextContent(
      "Rp150.000",
    );

    fireEvent.click(screen.getByRole("button", { name: "Toggle Privasi Utang" }));

    expect(screen.getByTestId("debts-summary-payable")).toHaveTextContent(
      "Rp ••••••",
    );
    expect(screen.getByTestId("debts-summary-receivable")).toHaveTextContent(
      "Rp ••••••",
    );
    expect(screen.getByTestId("debt-remaining-debt-priv-1")).toHaveTextContent(
      "Rp ••••••",
    );
  });
});
