import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FinancialDataProvider,
  useFinancialData,
} from "../context/FinancialDataContext";
import * as api from "../lib/api";
import type { WebTransactionsResponse } from "../types/chat";
import { HistoryTab } from "./HistoryTab";

const MOCK_RESPONSE: WebTransactionsResponse = {
  month: "2026-11",
  activeDaysInMonth: [24],
  wallets: [{ id: "w-bca", name: "BCA", balance: 2_500_000 }],
  categories: [
    { id: "c-lainnya", name: "Lainnya", slug: "lainnya", type: "expense", icon: "📌" },
  ],
  summary: {
    totalIncome: 0,
    totalExpense: 0,
    netCashflow: 0,
    count: 3,
  },
  pagination: {
    limit: 50,
    offset: 0,
    hasMore: false,
  },
  transactions: [
    {
      id: "tx-adj-pos",
      walletId: "w-bca",
      walletName: "BCA",
      categoryId: "c-lainnya",
      categoryName: "Penyesuaian",
      categorySlug: "lainnya",
      categoryIcon: "📌",
      type: "adjustment",
      amount: 450_000,
      signedDelta: 450_000,
      description: "Penyesuaian saldo (rekonsiliasi)",
      source: "web",
      transactionDate: "2026-11-24T04:00:00.000Z",
      createdAt: "2026-11-24T04:00:00.000Z",
    },
    {
      id: "tx-adj-neg",
      walletId: "w-bca",
      walletName: "BCA",
      categoryId: "c-lainnya",
      categoryName: "Penyesuaian",
      categorySlug: "lainnya",
      categoryIcon: "📌",
      type: "adjustment",
      amount: 125_000,
      signedDelta: -125_000,
      description: "Selisih m-banking",
      source: "web",
      transactionDate: "2026-11-24T03:00:00.000Z",
      createdAt: "2026-11-24T03:00:00.000Z",
    },
    {
      id: "tx-adj-legacy",
      walletId: "w-bca",
      walletName: "BCA",
      categoryId: "c-lainnya",
      categoryName: "Penyesuaian",
      categorySlug: "lainnya",
      categoryIcon: "📌",
      type: "adjustment",
      amount: 75_000,
      signedDelta: null,
      description: "Rekonsiliasi saldo BCA (+Rp75000)",
      source: "telegram",
      transactionDate: "2026-11-24T02:00:00.000Z",
      createdAt: "2026-11-24T02:00:00.000Z",
    },
  ],
};

describe("HistoryTab adjustment sign & filter", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders + and - signs for adjustment rows from signedDelta (with legacy fallback) and supports Penyesuaian filter chip", async () => {
    const fetchSpy = vi
      .spyOn(api, "fetchTransactions")
      .mockResolvedValue(MOCK_RESPONSE);

    render(
      <FinancialDataProvider>
        <HistoryTab
          token="test-token"
          onUnauthorized={vi.fn()}
          onGoToChatWithPrompt={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("+Rp450.000")).toBeInTheDocument();
    });

    expect(screen.getByText("-Rp125.000")).toBeInTheDocument();
    expect(screen.getByText("+Rp75.000")).toBeInTheDocument();
    // Filter chip + row badges for Penyesuaian
    expect(screen.getAllByText("Penyesuaian").length).toBeGreaterThanOrEqual(4);

    // Clicking the Penyesuaian filter chip calls fetchTransactions with type: "adjustment"
    const filterChip = screen.getByRole("button", { name: "Penyesuaian" });
    fireEvent.click(filterChip);

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenLastCalledWith(
        "test-token",
        expect.objectContaining({ type: "adjustment" }),
        expect.any(Function),
      );
    });
  });

  it("triggers global cross-month search (scope=all) when typing, allows toggling Semua Bulan <-> Bulan Ini, and resets on clear", async () => {
    const fetchSpy = vi
      .spyOn(api, "fetchTransactions")
      .mockResolvedValue(MOCK_RESPONSE);

    render(
      <FinancialDataProvider>
        <HistoryTab
          token="test-token"
          onUnauthorized={vi.fn()}
          onGoToChatWithPrompt={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Cari catatan" }));
    const searchInput = await screen.findByPlaceholderText("Cari catatan...");
    fireEvent.change(searchInput, { target: { value: "servis motor" } });

    // Chips appear immediately while typing
    const allMonthsBtn = await screen.findByRole("button", {
      name: "Semua Bulan",
    });
    const thisMonthBtn = screen.getByRole("button", { name: "Bulan Ini" });
    expect(allMonthsBtn).toBeInTheDocument();
    expect(thisMonthBtn).toBeInTheDocument();

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        "test-token",
        expect.objectContaining({
          q: "servis motor",
          scope: "all",
        }),
        expect.any(Function),
      );
    });

    // Toggle to Bulan Ini
    fireEvent.click(thisMonthBtn);
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenLastCalledWith(
        "test-token",
        expect.objectContaining({
          q: "servis motor",
          scope: "month",
        }),
        expect.any(Function),
      );
    });

    // Clear search resets back to month view
    fireEvent.click(screen.getByRole("button", { name: "Hapus pencarian" }));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenLastCalledWith(
        "test-token",
        expect.objectContaining({
          q: undefined,
          scope: "month",
        }),
        expect.any(Function),
      );
    });
  });

  it("protects talangan transactions in TransactionEditSheet: locks amount/wallet/type, preserves type='talangan' on save, and disables direct delete", async () => {
    const talanganResp: WebTransactionsResponse = {
      ...MOCK_RESPONSE,
      transactions: [
        {
          id: "tx-tal-1",
          walletId: "w-bca",
          walletName: "BCA",
          categoryId: "c-lainnya",
          categoryName: "Talangan",
          categorySlug: "lainnya",
          categoryIcon: "📌",
          type: "talangan",
          amount: 120_000,
          signedDelta: null,
          description: "Talangan Budi makan siang",
          source: "web",
          transactionDate: "2026-11-24T04:00:00.000Z",
          createdAt: "2026-11-24T04:00:00.000Z",
        },
      ],
    };

    vi.spyOn(api, "fetchTransactions").mockResolvedValue(talanganResp);
    const updateSpy = vi
      .spyOn(api, "updateTransaction")
      .mockResolvedValue({ transaction: {}, updatedWallets: [] });

    render(
      <FinancialDataProvider>
        <HistoryTab
          token="test-token"
          onUnauthorized={vi.fn()}
          onGoToChatWithPrompt={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    const rowBtn = await screen.findByText("Talangan Budi makan siang");
    fireEvent.click(rowBtn);

    // Direct delete button MUST NOT be present; guidance hint MUST be shown
    expect(screen.queryByRole("button", { name: /Hapus Catatan/i })).not.toBeInTheDocument();
    expect(screen.getByTestId("debt-linked-delete-hint")).toHaveTextContent(
      /Hutang & Piutang/i,
    );

    // Amount input MUST be disabled
    const amountInput = screen.getByDisplayValue("120000") as HTMLInputElement;
    expect(amountInput).toBeDisabled();

    // Editing description and saving MUST preserve type: "talangan" (never mutate to "expense")
    const descInput = screen.getByDisplayValue("Talangan Budi makan siang");
    fireEvent.change(descInput, { target: { value: "Talangan Budi (revisi)" } });
    fireEvent.click(screen.getByRole("button", { name: "Simpan" }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(
        "test-token",
        "tx-tal-1",
        expect.objectContaining({
          description: "Talangan Budi (revisi)",
          amount: 120_000,
          type: "talangan",
          walletId: "w-bca",
        }),
        expect.any(Function),
      );
    });
  });

  it("masks summary and transaction amounts when isBalanceHidden is toggled on via FinancialDataContext", async () => {
    vi.spyOn(api, "fetchTransactions").mockResolvedValue({
      ...MOCK_RESPONSE,
      summary: {
        totalIncome: 5_000_000,
        totalExpense: 1_250_000,
        netCashflow: 3_750_000,
        count: 3,
      },
    });

    function PrivacyToggleHarness() {
      const { toggleBalanceHidden } = useFinancialData();
      return (
        <button type="button" onClick={toggleBalanceHidden}>
          Toggle Privasi
        </button>
      );
    }

    render(
      <FinancialDataProvider>
        <PrivacyToggleHarness />
        <HistoryTab
          token="test-token"
          onUnauthorized={vi.fn()}
          onGoToChatWithPrompt={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    expect(await screen.findByTestId("history-summary-income")).toHaveTextContent(
      "+Rp5.000.000",
    );
    expect(screen.getByTestId("history-tx-amount-tx-adj-pos")).toHaveTextContent(
      "+Rp450.000",
    );

    fireEvent.click(screen.getByRole("button", { name: "Toggle Privasi" }));

    expect(screen.getByTestId("history-summary-income")).toHaveTextContent(
      "Rp ••••••",
    );
    expect(screen.getByTestId("history-summary-expense")).toHaveTextContent(
      "Rp ••••••",
    );
    expect(screen.getByTestId("history-tx-amount-tx-adj-pos")).toHaveTextContent(
      "Rp ••••••",
    );
  });

  it("removes inline + Catat from header and registers contextual FAB handlers for Tagihan and Pinjaman", async () => {
    vi.spyOn(api, "fetchTransactions").mockResolvedValue(MOCK_RESPONSE);
    vi.spyOn(api, "fetchRecurringBills").mockResolvedValue({
      bills: [],
      summary: {
        activeCount: 0,
        pausedCount: 0,
        dueThisMonthCount: 0,
        dueThisMonthTotal: 0,
        overdueCount: 0,
        dueTodayCount: 0,
        urgentCount: 0,
        todayWib: "2026-11-24",
        currentMonthWib: "2026-11",
      },
    });
    vi.spyOn(api, "fetchCategories").mockResolvedValue([]);
    vi.spyOn(api, "fetchDebts").mockResolvedValue({
      debts: [],
      summary: {
        totalPayableRemaining: 0,
        totalReceivableRemaining: 0,
        activePayableCount: 0,
        activeReceivableCount: 0,
      },
    });

    const fabHandlerRef: { current: (() => void) | null } = { current: null };
    const onSubTabChange = vi.fn();

    render(
      <FinancialDataProvider>
        <HistoryTab
          token="test-token"
          onUnauthorized={vi.fn()}
          onGoToChatWithPrompt={vi.fn()}
          onSubTabChange={onSubTabChange}
          onRegisterFabHandler={(fn) => {
            fabHandlerRef.current = fn;
          }}
        />
      </FinancialDataProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("+Rp450.000")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("history-quick-add-btn")).not.toBeInTheDocument();
    expect(fabHandlerRef.current).toBeNull();

    // Switch to Tagihan -> FAB opens Tambah Tagihan Rutin dialog
    fireEvent.click(screen.getByRole("tab", { name: /Tagihan/i }));
    await screen.findByText("Belum ada tagihan rutin");
    expect(onSubTabChange).toHaveBeenLastCalledWith("bills");
    expect(fabHandlerRef.current).not.toBeNull();
    fabHandlerRef.current?.();
    expect(await screen.findByRole("dialog", { name: "Tambah Tagihan Rutin" })).toBeInTheDocument();

    // Switch to Pinjaman -> FAB opens Catat Pinjaman dialog
    fireEvent.click(screen.getByRole("tab", { name: /Pinjaman/i }));
    await screen.findByText("Belum ada catatan pinjaman");
    expect(onSubTabChange).toHaveBeenLastCalledWith("debts");
    expect(fabHandlerRef.current).not.toBeNull();
    fabHandlerRef.current?.();
    expect(await screen.findByText("Catat Pinjaman")).toBeInTheDocument();
  });
});
