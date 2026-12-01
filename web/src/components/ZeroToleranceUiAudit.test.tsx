import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { ApiError } from "../lib/api";
import { MarkdownLite } from "../lib/markdownLite";
import { FinancialDataProvider } from "../context/FinancialDataContext";
import {
  formatThousandsInput,
  parseThousandsInput,
} from "./audit/AuditReconcileSheet";
import { formatMessageTime } from "./chat/chatMessageUtils";
import { QuickEditTransactionSheet } from "./chat/QuickEditTransactionSheet";
import { QuickAddSheet } from "./QuickAddSheet";

describe("Zero-Tolerance Web PWA Hardening Regressions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks negative balance entry in AuditReconcileSheet input helpers", () => {
    expect(formatThousandsInput("-50000")).toBe("50.000");
    expect(parseThousandsInput("-50000")).toBeNull();
    expect(parseThousandsInput("0")).toBe(0);
    expect(parseThousandsInput("150.000")).toBe(150_000);
  });

  it("renders chat timestamps consistently in Asia/Jakarta (WIB) regardless of host OS timezone", () => {
    // 2026-11-30T17:30:00.000Z === 2026-12-01 00:30 WIB
    const wib = formatMessageTime("2026-11-30T17:30:00.000Z");
    expect(wib).toMatch(/^00[:.]30$/);
  });

  it("preserves literal math asterisks (2 * 3 * 4 = 24) without broken italicization in MarkdownLite", () => {
    const { container } = render(
      <MarkdownLite text="Perhitungan 2 * 3 * 4 = 24 dan *catatan* **penting**" />,
    );
    expect(container.textContent).toContain("2 * 3 * 4 = 24");
    const ems = container.querySelectorAll("em");
    expect(ems).toHaveLength(1);
    expect(ems[0].textContent).toBe("catatan");
    const strongs = container.querySelectorAll("strong");
    expect(strongs).toHaveLength(1);
    expect(strongs[0].textContent).toBe("penting");
  });

  it("locks Nominal & Dompet inputs when QuickEditTransactionSheet edits a transfer and preserves original WIB time", async () => {
    vi.spyOn(api, "fetchTransactions").mockResolvedValue({
      month: "2026-11",
      transactions: [],
      wallets: [
        { id: "w-bca", name: "BCA", balance: 1_000_000 },
        { id: "w-gopay", name: "GoPay", balance: 500_000 },
      ],
      categories: [],
      summary: { totalIncome: 0, totalExpense: 0, netCashflow: 0, count: 0 },
      pagination: { limit: 1, offset: 0, hasMore: false },
      activeDaysInMonth: [],
    });

    const updateSpy = vi.spyOn(api, "updateTransaction").mockResolvedValue({
      transaction: {},
      updatedWallets: [],
    });
    const onSaved = vi.fn();
    const user = userEvent.setup();

    render(
      <QuickEditTransactionSheet
        isOpen={true}
        token="test-token"
        onUnauthorized={vi.fn()}
        onClose={vi.fn()}
        onSaved={onSaved}
        txMeta={{
          transactionId: "tx-trf-1",
          type: "transfer",
          amount: 250_000,
          description: "Pindah saldo",
          categoryId: null,
          categoryName: "Transfer",
          walletId: "w-bca",
          walletName: "BCA",
          transactionDate: "2026-11-24T08:15:30+07:00",
        }}
      />,
    );

    const amountInput = await screen.findByLabelText("Nominal (Rp)");
    const walletSelect = screen.getByLabelText("Dompet");
    expect(amountInput).toBeDisabled();
    expect(walletSelect).toBeDisabled();

    const descInput = screen.getByLabelText("Keterangan");
    await user.clear(descInput);
    await user.type(descInput, "Top up GoPay bulanan");
    await user.click(screen.getByRole("button", { name: "Simpan Perubahan" }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(
        "test-token",
        "tx-trf-1",
        expect.objectContaining({
          description: "Top up GoPay bulanan",
          amount: 250_000,
          walletId: "w-bca",
          transactionDate: "2026-11-24T08:15:30+07:00",
        }),
        expect.any(Function),
      );
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("rotates Idempotency-Key when clicking 'Tetap Simpan' in QuickAddSheet after 409 duplicate warning", async () => {
    vi.spyOn(api, "fetchManagedWallets").mockResolvedValue({
      defaultWalletId: "w-bca",
      wallets: [
        {
          id: "w-bca",
          name: "BCA",
          slug: "bca",
          type: "bank",
          initialBalance: 2_000_000,
          currentBalance: 2_000_000,
          isArchived: false,
          archivedAt: null,
          lastReconciledAt: null,
          isDefault: true,
        },
      ],
    });

    const createSpy = vi
      .spyOn(api, "createManualTransaction")
      .mockRejectedValueOnce(
        new ApiError("Transaksi serupa terdeteksi", 409, {
          code: "DUPLICATE_TRANSACTION_DETECTED",
        }),
      )
      .mockResolvedValueOnce({ transaction: { transaction_id: "tx-2" } });

    const onSaved = vi.fn();
    const user = userEvent.setup();

    render(
      <FinancialDataProvider>
        <QuickAddSheet
          isOpen={true}
          onClose={vi.fn()}
          token="test-token"
          onUnauthorized={vi.fn()}
          onSaved={onSaved}
        />
      </FinancialDataProvider>,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Dompet")).toHaveValue("w-bca");
    });

    fireEvent.change(screen.getByLabelText("Nominal (Rp)"), {
      target: { value: "25000" },
    });
    await user.type(screen.getByLabelText("Keterangan"), "Kopi Susu");
    await user.click(screen.getByRole("button", { name: "Simpan Catatan" }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Tetap Simpan" }),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Tetap Simpan" }));
    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(2);
    });

    const firstKey = createSpy.mock.calls[0][3];
    const secondKey = createSpy.mock.calls[1][3];
    expect(firstKey).toBeTruthy();
    expect(secondKey).toBeTruthy();
    expect(secondKey).not.toBe(firstKey);
  });
});
