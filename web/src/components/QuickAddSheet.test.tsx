import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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
      const walletGroup = screen.getByRole("group", { name: "Dompet" });
      expect(
        within(walletGroup).getByRole("button", { name: /BCA/i }),
      ).toHaveAttribute("aria-pressed", "true");
    });

    // Dialog backdrop uses z-[60] (above bottom nav z-20, below AppUpdateModal z-[70])
    expect(screen.getByRole("dialog", { name: "Catat Transaksi Cepat" }).className).toContain(
      "z-[60]",
    );

    // Type numeric amount -> formatted as 45.000
    const amountInput = screen.getByLabelText("Nominal (Rp)");
    fireEvent.change(amountInput, { target: { value: "45000" } });
    expect(amountInput).toHaveValue("45.000");

    // Switch to Transfer tab -> shows Dari Dompet (w-bca) & Ke Dompet (w-gopay), excludes w-bca from destination chips
    await user.click(screen.getByRole("button", { name: "Transfer" }));
    const fromGroup = screen.getByRole("group", { name: "Dari Dompet" });
    const toGroup = screen.getByRole("group", { name: "Ke Dompet" });
    expect(
      within(fromGroup).getByRole("button", { name: /BCA/i }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      within(toGroup).getByRole("button", { name: /GoPay/i }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      within(toGroup).queryByRole("button", { name: /BCA/i }),
    ).not.toBeInTheDocument();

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
      const catGroup = screen.getByRole("group", { name: "Kategori" });
      expect(
        within(catGroup).getByRole("button", { name: "Otomatis" }),
      ).toHaveAttribute("aria-pressed", "true");
      expect(
        within(catGroup).getByRole("button", { name: /Makanan & Minuman/i }),
      ).toBeInTheDocument();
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

  it("supports 1-tap wallet and category chip selection for expense submission", async () => {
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
    vi.spyOn(api, "fetchCategories").mockResolvedValue([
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
      .mockResolvedValue({ transaction: { transaction_id: "tx-exp-1" } });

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

    const walletGroup = await screen.findByRole("group", { name: "Dompet" });
    const gopayChip = await within(walletGroup).findByRole("button", {
      name: /GoPay/i,
    });
    await user.click(gopayChip);
    expect(gopayChip).toHaveAttribute("aria-pressed", "true");

    const catGroup = screen.getByRole("group", { name: "Kategori" });
    const makanChip = await within(catGroup).findByRole("button", {
      name: /Makanan & Minuman/i,
    });
    await user.click(makanChip);
    expect(makanChip).toHaveAttribute("aria-pressed", "true");

    fireEvent.change(screen.getByLabelText("Nominal (Rp)"), {
      target: { value: "28000" },
    });
    await user.type(screen.getByLabelText("Keterangan"), "Bakmi ayam");
    await user.click(screen.getByRole("button", { name: "Simpan Catatan" }));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        "test-token",
        expect.objectContaining({
          type: "expense",
          amount: 28_000,
          description: "Bakmi ayam",
          walletId: "w-gopay",
          categoryId: "cat-makan",
        }),
        expect.any(Function),
        expect.any(String),
      );
    });
    expect(onSaved).toHaveBeenCalledWith("Pengeluaran berhasil dicatat.");
  });
});
