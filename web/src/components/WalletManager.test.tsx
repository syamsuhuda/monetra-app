import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "../lib/api";
import { WalletManager } from "./WalletManager";

describe("WalletManager", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lists wallets, disables archive for non-zero balance, creates a new wallet, renames, and sets default", async () => {
    vi.spyOn(api, "fetchManagedWallets").mockResolvedValue({
      defaultWalletId: "w-bca",
      wallets: [
        {
          id: "w-bca",
          name: "BCA",
          slug: "bca",
          type: "bank",
          initialBalance: 1_500_000,
          currentBalance: 1_500_000,
          isArchived: false,
          archivedAt: null,
          lastReconciledAt: null,
          isDefault: true,
        },
        {
          id: "w-ovo",
          name: "OVO",
          slug: "ovo",
          type: "ewallet",
          initialBalance: 0,
          currentBalance: 0,
          isArchived: false,
          archivedAt: null,
          lastReconciledAt: null,
          isDefault: false,
        },
      ],
    });

    const createSpy = vi.spyOn(api, "createWallet").mockResolvedValue({
      wallet: {
        id: "w-jago",
        name: "Bank Jago",
        slug: "bank-jago",
        type: "bank",
        initialBalance: 300_000,
        currentBalance: 300_000,
        isArchived: false,
        archivedAt: null,
        lastReconciledAt: null,
        isDefault: false,
      },
    });
    const updateSpy = vi.spyOn(api, "updateWallet").mockResolvedValue({
      wallet: {
        id: "w-ovo",
        name: "OVO Cash",
        slug: "ovo-cash",
        type: "ewallet",
        initialBalance: 0,
        currentBalance: 0,
        isArchived: false,
        archivedAt: null,
        lastReconciledAt: null,
        isDefault: false,
      },
    });
    const defaultSpy = vi
      .spyOn(api, "setDefaultWallet")
      .mockResolvedValue({ defaultWalletId: "w-ovo" });

    const onChanged = vi.fn();
    const user = userEvent.setup();

    render(
      <WalletManager
        token="test-token"
        onUnauthorized={vi.fn()}
        onWalletsChanged={onChanged}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("BCA")).toBeInTheDocument();
    });

    // Archive button for BCA (balance Rp1.500.000) is disabled, while OVO (Rp0) is enabled
    expect(screen.getByRole("button", { name: "Arsipkan BCA" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Arsipkan OVO" })).toBeEnabled();

    // Create new wallet
    await user.click(screen.getByRole("button", { name: "Tambah Dompet" }));
    await user.type(
      screen.getByPlaceholderText("Nama dompet (misal: Bank Jago, Blu)"),
      "Bank Jago",
    );
    await user.type(screen.getByPlaceholderText("Saldo awal (Rp0)"), "300000");
    await user.click(screen.getByRole("button", { name: "Simpan Dompet" }));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        "test-token",
        { name: "Bank Jago", initialBalance: 300_000, type: "bank" },
        expect.any(Function),
      );
    });

    // Rename OVO
    await user.click(screen.getByRole("button", { name: "Ubah nama OVO" }));
    const renameInput = screen.getByLabelText("Nama baru untuk OVO");
    await user.clear(renameInput);
    await user.type(renameInput, "OVO Cash");
    await user.click(screen.getByRole("button", { name: "Simpan" }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(
        "test-token",
        "w-ovo",
        { name: "OVO Cash" },
        expect.any(Function),
      );
    });

    // Set OVO as default
    await user.click(screen.getByRole("button", { name: "Jadikan OVO utama" }));
    await waitFor(() => {
      expect(defaultSpy).toHaveBeenCalledWith(
        "test-token",
        "w-ovo",
        expect.any(Function),
      );
    });
    expect(onChanged).toHaveBeenCalledTimes(3);
  });
});
