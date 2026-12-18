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

    // Collapsed rows should not repeat the archive hint text
    expect(screen.queryByText(/Arsip tersedia jika saldo Rp0/i)).not.toBeInTheDocument();

    // Archive button for BCA (balance Rp1.500.000) is disabled, while OVO (Rp0) is enabled
    await user.click(screen.getByRole("button", { name: "Aksi untuk BCA" }));
    expect(screen.getByRole("button", { name: "Arsipkan BCA" })).toBeDisabled();
    expect(
      screen.getByText("Kosongkan saldo ke Rp0 dulu untuk mengarsipkan"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Aksi untuk OVO" }));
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

    // Set OVO as default (re-open action menu after rename closes it)
    await user.click(screen.getByRole("button", { name: "Aksi untuk OVO" }));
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

  it("supports creating and toggling Dana Darurat on active wallets only (not archived wallets)", async () => {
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
          isEmergencyFund: false,
          archivedAt: null,
          lastReconciledAt: null,
          isDefault: true,
        },
        {
          id: "w-old",
          name: "Arsip Lama",
          slug: "arsip-lama",
          type: "bank",
          initialBalance: 0,
          currentBalance: 0,
          isArchived: true,
          isEmergencyFund: false,
          archivedAt: "2026-01-01T00:00:00.000Z",
          lastReconciledAt: null,
          isDefault: false,
        },
      ],
    });

    const createSpy = vi.spyOn(api, "createWallet").mockResolvedValue({
      wallet: {
        id: "w-rdpu",
        name: "Bibit RDPU",
        slug: "bibit-rdpu",
        type: "investment",
        initialBalance: 5_000_000,
        currentBalance: 5_000_000,
        isArchived: false,
        isEmergencyFund: true,
        archivedAt: null,
        lastReconciledAt: null,
        isDefault: false,
      },
    });
    const updateSpy = vi.spyOn(api, "updateWallet").mockResolvedValue({
      wallet: {
        id: "w-bca",
        name: "BCA",
        slug: "bca",
        type: "bank",
        initialBalance: 2_000_000,
        currentBalance: 2_000_000,
        isArchived: false,
        isEmergencyFund: true,
        archivedAt: null,
        lastReconciledAt: null,
        isDefault: true,
      },
    });

    const user = userEvent.setup();
    render(<WalletManager token="test-token" onUnauthorized={vi.fn()} />);

    await screen.findByText("BCA");

    // Toggle active wallet BCA as Dana Darurat
    await user.click(screen.getByRole("button", { name: "Aksi untuk BCA" }));
    await user.click(
      screen.getByRole("button", { name: "Tandai BCA sebagai Dana Darurat" }),
    );
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(
        "test-token",
        "w-bca",
        { isEmergencyFund: true },
        expect.any(Function),
      );
    });

    // Expand archived wallets: archived wallet MUST NOT have Dana Darurat toggle
    await user.click(screen.getByRole("button", { name: /Dompet Diarsipkan/i }));
    expect(screen.getByText("Arsip Lama")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Arsip Lama.*Dana Darurat/i }),
    ).not.toBeInTheDocument();

    // Create new wallet with Dana Darurat checked -> sends isEmergencyFund: true
    await user.click(screen.getByRole("button", { name: "Tambah Dompet" }));
    await user.type(
      screen.getByPlaceholderText("Nama dompet (misal: Bank Jago, Blu)"),
      "Bibit RDPU",
    );
    await user.type(screen.getByPlaceholderText("Saldo awal (Rp0)"), "5000000");
    await user.click(screen.getByLabelText(/Tandai sebagai Dana Darurat/i));
    await user.click(screen.getByRole("button", { name: "Simpan Dompet" }));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        "test-token",
        {
          name: "Bibit RDPU",
          initialBalance: 5_000_000,
          type: "bank",
          isEmergencyFund: true,
        },
        expect.any(Function),
      );
    });
  });
});
