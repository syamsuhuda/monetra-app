import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { QuickAddSheet } from "./QuickAddSheet";

describe("QuickAddSheet", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("formats Rupiah input, defaults to primary wallet, switches to Transfer preventing same wallet, and submits with Idempotency-Key", async () => {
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
        {
          id: "w-gopay",
          name: "GoPay",
          slug: "gopay",
          type: "ewallet",
          initialBalance: 300_000,
          currentBalance: 300_000,
          isArchived: false,
          archivedAt: null,
          lastReconciledAt: null,
          isDefault: false,
        },
      ],
    });

    const createSpy = vi
      .spyOn(api, "createManualTransaction")
      .mockResolvedValue({ transaction: { transaction_id: "tx-1" } });

    const onSaved = vi.fn();
    const user = userEvent.setup();

    render(
      <QuickAddSheet
        isOpen={true}
        onClose={vi.fn()}
        token="test-token"
        onUnauthorized={vi.fn()}
        onSaved={onSaved}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Dompet")).toHaveValue("w-bca");
    });

    // Type numeric amount -> formatted as 45.000
    const amountInput = screen.getByLabelText("Nominal (Rp)");
    fireEvent.change(amountInput, { target: { value: "45000" } });
    expect(amountInput).toHaveValue("45.000");

    // Switch to Transfer tab -> shows Dari Dompet (w-bca) & Ke Dompet (w-gopay), excludes w-bca from destination options
    await user.click(screen.getByRole("button", { name: "Transfer" }));
    const fromSelect = screen.getByLabelText("Dari Dompet") as HTMLSelectElement;
    const toSelect = screen.getByLabelText("Ke Dompet") as HTMLSelectElement;
    expect(fromSelect.value).toBe("w-bca");
    expect(toSelect.value).toBe("w-gopay");
    expect(
      Array.from(toSelect.options).map((o) => o.value),
    ).not.toContain("w-bca");

    await user.click(screen.getByRole("button", { name: "Simpan Catatan" }));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        "test-token",
        expect.objectContaining({
          type: "transfer",
          amount: 45_000,
          walletId: "w-bca",
          toWalletId: "w-gopay",
        }),
        expect.any(Function),
        expect.any(String),
      );
    });
    expect(onSaved).toHaveBeenCalledWith("Transfer saldo berhasil dicatat.");
  });

  it("lazy-fetches categories when opened from Dashboard without initialCategories, sends adminFee on Transfer, and has keyboard-safe scroll container", async () => {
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
        {
          id: "w-gopay",
          name: "GoPay",
          slug: "gopay",
          type: "ewallet",
          initialBalance: 300_000,
          currentBalance: 300_000,
          isArchived: false,
          archivedAt: null,
          lastReconciledAt: null,
          isDefault: false,
        },
      ],
    });
    const fetchCatsSpy = vi.spyOn(api, "fetchCategories").mockResolvedValue([
      {
        id: "cat-makan",
        name: "Makanan & Minuman",
        slug: "makanan-minuman",
        type: "expense",
        icon: "🍜",
      },
    ]);
    const createSpy = vi
      .spyOn(api, "createManualTransaction")
      .mockResolvedValue({ transaction: { transaction_id: "tx-trf-fee" } });

    const user = userEvent.setup();

    render(
      <QuickAddSheet
        isOpen={true}
        onClose={vi.fn()}
        token="test-token"
        onUnauthorized={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const card = screen.getByTestId("quick-add-sheet-card");
    expect(card.className).toContain("max-h-[90dvh]");
    expect(card.className).toContain("overflow-y-auto");

    await waitFor(() => {
      expect(fetchCatsSpy).toHaveBeenCalledWith("test-token", expect.any(Function));
    });
    await waitFor(() => {
      const catSelect = screen.getByLabelText("Kategori") as HTMLSelectElement;
      expect(Array.from(catSelect.options).map((o) => o.value)).toContain(
        "cat-makan",
      );
    });

    // Switch to Transfer tab and enter optional Biaya Admin (2500 -> 2.500)
    await user.click(screen.getByRole("button", { name: "Transfer" }));
    fireEvent.change(screen.getByLabelText("Nominal (Rp)"), {
      target: { value: "100000" },
    });
    const adminFeeInput = screen.getByLabelText("Biaya Admin (opsional)");
    fireEvent.change(adminFeeInput, { target: { value: "2500" } });
    expect(adminFeeInput).toHaveValue("2.500");

    await user.click(screen.getByRole("button", { name: "Simpan Catatan" }));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        "test-token",
        expect.objectContaining({
          type: "transfer",
          amount: 100_000,
          adminFee: 2_500,
          walletId: "w-bca",
          toWalletId: "w-gopay",
        }),
        expect.any(Function),
        expect.any(String),
      );
    });
  });

  it("supports preset amount chips, wallet chip switching, and Escape key dismissal when idle", async () => {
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
        {
          id: "w-gopay",
          name: "GoPay",
          slug: "gopay",
          type: "ewallet",
          initialBalance: 300_000,
          currentBalance: 300_000,
          isArchived: false,
          archivedAt: null,
          lastReconciledAt: null,
          isDefault: false,
        },
      ],
    });
    const onClose = vi.fn();
    const user = userEvent.setup();

    render(
      <QuickAddSheet
        isOpen={true}
        onClose={onClose}
        token="test-token"
        onUnauthorized={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText("Dompet")).toHaveValue("w-bca");
    });

    await user.click(screen.getByRole("button", { name: "50rb" }));
    expect(screen.getByLabelText("Nominal (Rp)")).toHaveValue("50.000");

    await user.click(screen.getByRole("button", { name: "GoPay" }));
    expect(screen.getByLabelText("Dompet")).toHaveValue("w-gopay");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
