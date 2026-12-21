import { Blob as NodeBlob } from "node:buffer";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as financialCtx from "../context/FinancialDataContext";
import * as api from "../lib/api";
import {
  encryptBackupSnapshot,
  type BackupSnapshot,
} from "../lib/backupCrypto";
import { BackupRestoreSheet } from "./BackupRestoreSheet";

const SAMPLE_SNAPSHOT: BackupSnapshot = {
  schemaVersion: 1,
  exportedAt: "2026-11-24T07:00:00.000Z",
  userPreferences: {
    defaultWalletId: "11111111-1111-4111-8111-111111111111",
  },
  systemCategoryRefs: [],
  counts: {
    wallets: 2,
    categories: 1,
    paymentAccounts: 1,
    savingsGoals: 0,
    budgets: 2,
    receivables: 0,
    debts: 1,
    transactions: 12,
    debtPayments: 1,
    walletReconciliations: 1,
  },
  data: {
    wallets: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        name: "BCA",
        slug: "bca",
        type: "bank",
        initial_balance: 1_000_000,
        current_balance: 1_000_000,
        is_archived: false,
      },
    ],
    categories: [],
    paymentAccounts: [],
    savingsGoals: [],
    budgets: [],
    receivables: [],
    debts: [],
    transactions: [],
    debtPayments: [],
    walletReconciliations: [],
  },
};

describe("BackupRestoreSheet", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates and downloads an encrypted backup locally after Step-Up PIN verification", async () => {
    const user = userEvent.setup();
    const notifySpy = vi.fn();
    vi.spyOn(financialCtx, "useFinancialData").mockReturnValue({
      dataVersion: 0,
      notifyDataChanged: notifySpy,
      isBalanceHidden: false,
      toggleBalanceHidden: vi.fn(),
    });

    const exportSpy = vi
      .spyOn(api, "exportBackupSnapshot")
      .mockResolvedValue({ snapshot: SAMPLE_SNAPSHOT });
    const onBackupCompleted = vi.fn();

    const createObjectUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:monetra-backup");
    const revokeObjectUrlSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    const { unmount } = render(
      <BackupRestoreSheet
        isOpen
        onClose={vi.fn()}
        token="test-token"
        onUnauthorized={vi.fn()}
        onBackupCompleted={onBackupCompleted}
      />,
    );

    const submitBtn = screen.getByRole("button", {
      name: /Buat & Unduh Backup Terenkripsi/i,
    });
    expect(submitBtn).toBeDisabled();

    await user.type(
      screen.getByLabelText(/Kata Sandi Backup \(min\. 8 karakter\)/i),
      "Monetra#Strong2026",
    );
    await user.type(
      screen.getByLabelText(/Ulangi Kata Sandi Backup/i),
      "Monetra#Strong2026",
    );
    await user.type(screen.getByLabelText(/Verifikasi PIN Monetra/i), "123456");

    expect(submitBtn).toBeEnabled();
    await user.click(submitBtn);

    await waitFor(() => {
      expect(exportSpy).toHaveBeenCalledWith(
        "test-token",
        "123456",
        expect.any(Function),
      );
      expect(
        screen.getByText(/Backup terenkripsi berhasil diunduh!/i),
      ).toBeInTheDocument();
    });

    expect(createObjectUrlSpy).toHaveBeenCalled();
    const downloadedBlob = createObjectUrlSpy.mock.calls[0]?.[0] as Blob;
    expect(downloadedBlob.type).toBe("application/octet-stream");
    expect(anchorClickSpy).toHaveBeenCalled();
    // Delay revoke to 60s so mobile browsers can finish downloading, and clean up on unmount
    expect(revokeObjectUrlSpy).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: /Unduh Ulang/i }),
    ).toBeInTheDocument();
    unmount();
    expect(revokeObjectUrlSpy).toHaveBeenCalled();
    expect(onBackupCompleted).toHaveBeenCalledTimes(1);
  });

  it("completes the 3-step Restore Wizard (decrypt -> preview diff -> PULIHKAN + PIN -> notifyDataChanged)", async () => {
    const user = userEvent.setup();
    const notifySpy = vi.fn();
    vi.spyOn(financialCtx, "useFinancialData").mockReturnValue({
      dataVersion: 0,
      notifyDataChanged: notifySpy,
      isBalanceHidden: false,
      toggleBalanceHidden: vi.fn(),
    });

    const encrypted = await encryptBackupSnapshot(
      SAMPLE_SNAPSHOT,
      "RestorePass#2026",
      { iterations: 100_000, compress: false },
    );
    const serialized = JSON.stringify(encrypted);

    const validateSpy = vi
      .spyOn(api, "validateBackupSnapshot")
      .mockResolvedValue({
        valid: true,
        schemaVersion: 1,
        exportedAt: SAMPLE_SNAPSHOT.exportedAt,
        backupCounts: SAMPLE_SNAPSHOT.counts,
        currentCounts: {
          wallets: 1,
          categories: 0,
          paymentAccounts: 0,
          savingsGoals: 0,
          budgets: 0,
          receivables: 0,
          debts: 0,
          transactions: 3,
          debtPayments: 0,
          walletReconciliations: 0,
        },
        warnings: [],
      });

    const restoreSpy = vi
      .spyOn(api, "restoreBackupSnapshot")
      .mockResolvedValue({
        restored: true,
        restoredAt: "2026-11-24T08:15:00.000Z",
        restoredCounts: SAMPLE_SNAPSHOT.counts,
      });

    render(
      <BackupRestoreSheet
        isOpen
        onClose={vi.fn()}
        token="test-token"
        onUnauthorized={vi.fn()}
      />,
    );

    // Switch to Restore tab
    await user.click(screen.getByRole("tab", { name: /Pulihkan Data/i }));

    // Upload encrypted backup file
    const fileInput = screen.getByLabelText(/Pilih File Backup/i);
    const mockFile = new File([serialized], "monetra-backup-20261124-1400-WIB.monetra-backup", {
      type: "application/json",
    });
    Object.defineProperty(mockFile, "text", {
      value: async () => serialized,
    });
    fireEvent.change(fileInput, { target: { files: [mockFile] } });

    // Non-sensitive summaryHint preview appears
    await waitFor(() => {
      expect(screen.getByText(/12 transaksi/i)).toBeInTheDocument();
    });

    // Enter passphrase and decrypt + validate
    await user.type(
      screen.getByLabelText(/Kata Sandi \/ Kunci Pemulihan/i),
      "RestorePass#2026",
    );
    await user.click(
      screen.getByRole("button", { name: /Buka & Periksa File Backup/i }),
    );

    // Step 2: Comparison table rendered
    await waitFor(() => {
      expect(validateSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/Perbandingan Data/i)).toBeInTheDocument();
      expect(
        screen.getByText(/PIN, Sidik Jari, dan Email Pemulihan tetap aman/i),
      ).toBeInTheDocument();
    });

    // Advance to Step 3: Double confirmation
    await user.click(
      screen.getByRole("button", { name: /Lanjut ke Konfirmasi/i }),
    );

    const execBtn = screen.getByRole("button", {
      name: /Pulihkan Data Sekarang/i,
    });
    expect(execBtn).toBeDisabled();

    await user.type(screen.getByLabelText(/Ketik/i), "PULIHKAN");
    await user.type(screen.getByLabelText(/Masukkan PIN Monetra/i), "123456");
    expect(execBtn).toBeEnabled();

    await user.click(execBtn);

    // Step 4: Success screen + notifyDataChanged called
    await waitFor(() => {
      expect(restoreSpy).toHaveBeenCalledWith(
        "test-token",
        expect.objectContaining({
          pin: "123456",
          confirmationText: "PULIHKAN",
        }),
        expect.any(Function),
      );
      expect(screen.getByText(/Data Berhasil Dipulihkan!/i)).toBeInTheDocument();
      expect(notifySpy).toHaveBeenCalledTimes(1);
    });
  });

  it("displays an inline error without closing when restore rejects with HTTP 422 drift", async () => {
    const user = userEvent.setup();
    vi.spyOn(financialCtx, "useFinancialData").mockReturnValue({
      dataVersion: 0,
      notifyDataChanged: vi.fn(),
      isBalanceHidden: false,
      toggleBalanceHidden: vi.fn(),
    });

    const encrypted = await encryptBackupSnapshot(
      SAMPLE_SNAPSHOT,
      "DriftPass#2026",
      { iterations: 100_000, compress: false },
    );
    const serialized = JSON.stringify(encrypted);

    vi.spyOn(api, "validateBackupSnapshot").mockResolvedValue({
      valid: true,
      schemaVersion: 1,
      exportedAt: SAMPLE_SNAPSHOT.exportedAt,
      backupCounts: SAMPLE_SNAPSHOT.counts,
      currentCounts: SAMPLE_SNAPSHOT.counts,
      warnings: [],
    });

    vi.spyOn(api, "restoreBackupSnapshot").mockRejectedValue(
      new api.ApiError(
        "Pemulihan dibatalkan otomatis: saldo dompet tidak sinkron.",
        422,
        { code: "RESTORE_LEDGER_DRIFT_DETECTED" },
      ),
    );

    const onClose = vi.fn();
    render(
      <BackupRestoreSheet
        isOpen
        onClose={onClose}
        token="test-token"
        onUnauthorized={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("tab", { name: /Pulihkan Data/i }));

    const fileInput = screen.getByLabelText(/Pilih File Backup/i);
    const mockFile = new File([serialized], "backup.monetra-backup", {
      type: "application/json",
    });
    Object.defineProperty(mockFile, "text", { value: async () => serialized });
    fireEvent.change(fileInput, { target: { files: [mockFile] } });

    await waitFor(() => {
      expect(screen.getByLabelText(/Kata Sandi \/ Kunci Pemulihan/i)).toBeInTheDocument();
    });

    await user.type(
      screen.getByLabelText(/Kata Sandi \/ Kunci Pemulihan/i),
      "DriftPass#2026",
    );
    await user.click(
      screen.getByRole("button", { name: /Buka & Periksa File Backup/i }),
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Lanjut ke Konfirmasi/i })).toBeInTheDocument();
    });
    await user.click(
      screen.getByRole("button", { name: /Lanjut ke Konfirmasi/i }),
    );

    await user.type(screen.getByLabelText(/Ketik/i), "PULIHKAN");
    await user.type(screen.getByLabelText(/Masukkan PIN Monetra/i), "123456");
    await user.click(
      screen.getByRole("button", { name: /Pulihkan Data Sekarang/i }),
    );

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Pemulihan dibatalkan otomatis/i,
      );
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("displays clear recovery guidance on 423 PIN_HARD_LOCKED during Step-Up backup export without logging user out", async () => {
    const user = userEvent.setup();
    vi.spyOn(financialCtx, "useFinancialData").mockReturnValue({
      dataVersion: 0,
      notifyDataChanged: vi.fn(),
      isBalanceHidden: false,
      toggleBalanceHidden: vi.fn(),
    });
    vi.spyOn(api, "exportBackupSnapshot").mockRejectedValueOnce(
      new api.ApiError("Login PIN dibekukan.", 423, {
        code: "PIN_HARD_LOCKED",
        isHardLocked: true,
        lockoutLevel: 4,
        recoveryMethods: ["passkey", "otp_email"],
      }),
    );

    const onUnauthorized = vi.fn();
    render(
      <BackupRestoreSheet
        isOpen
        onClose={vi.fn()}
        token="test-token"
        onUnauthorized={onUnauthorized}
      />,
    );

    await user.type(
      screen.getByLabelText(/Kata Sandi Backup \(min\. 8 karakter\)/i),
      "Monetra#Strong2026",
    );
    await user.type(
      screen.getByLabelText(/Ulangi Kata Sandi Backup/i),
      "Monetra#Strong2026",
    );
    await user.type(screen.getByLabelText(/Verifikasi PIN Monetra/i), "123456");
    await user.click(
      screen.getByRole("button", { name: /Buat & Unduh Backup Terenkripsi/i }),
    );

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /dibekukan otomatis.*Passkey.*Reset PIN via Email OTP/i,
      );
    });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("shows a size warning when exported backup content is >= 3.5 MB", async () => {
    const user = userEvent.setup();
    vi.spyOn(financialCtx, "useFinancialData").mockReturnValue({
      dataVersion: 0,
      notifyDataChanged: vi.fn(),
      isBalanceHidden: false,
      toggleBalanceHidden: vi.fn(),
    });
    const bigSnapshot: BackupSnapshot = {
      ...SAMPLE_SNAPSHOT,
      data: {
        ...SAMPLE_SNAPSHOT.data,
        transactions: [
          {
            id: "44444444-4444-4444-8444-444444444444",
            wallet_id: "11111111-1111-4111-8111-111111111111",
            category_id: "33333333-3333-4333-8333-333333333333",
            type: "expense",
            amount: 10_000,
            description: "x".repeat(3_700_000),
          },
        ],
      },
    };
    vi.spyOn(api, "exportBackupSnapshot").mockResolvedValue({ snapshot: bigSnapshot });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:big-backup");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    render(
      <BackupRestoreSheet
        isOpen
        onClose={vi.fn()}
        token="test-token"
        onUnauthorized={vi.fn()}
      />,
    );

    await user.type(
      screen.getByLabelText(/Kata Sandi Backup \(min\. 8 karakter\)/i),
      "Monetra#Strong2026",
    );
    await user.type(
      screen.getByLabelText(/Ulangi Kata Sandi Backup/i),
      "Monetra#Strong2026",
    );
    await user.type(screen.getByLabelText(/Verifikasi PIN Monetra/i), "123456");
    await user.click(
      screen.getByRole("button", { name: /Buat & Unduh Backup Terenkripsi/i }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("backup-size-warning")).toHaveTextContent(
        /mendekati batas maksimal 5 MB/i,
      );
    });
  });

  it("blocks restore before calling validateBackupSnapshot when decrypted content exceeds 5 MB (while keeping v1 310k backups decryptable)", async () => {
    const user = userEvent.setup();
    vi.spyOn(financialCtx, "useFinancialData").mockReturnValue({
      dataVersion: 0,
      notifyDataChanged: vi.fn(),
      isBalanceHidden: false,
      toggleBalanceHidden: vi.fn(),
    });
    const oversizedSnapshot: BackupSnapshot = {
      ...SAMPLE_SNAPSHOT,
      data: {
        ...SAMPLE_SNAPSHOT.data,
        transactions: [
          {
            id: "44444444-4444-4444-8444-444444444444",
            wallet_id: "11111111-1111-4111-8111-111111111111",
            category_id: "33333333-3333-4333-8333-333333333333",
            type: "expense",
            amount: 10_000,
            description: "z".repeat(5_300_000),
          },
        ],
      },
    };
    // jsdom Blob lacks .stream(); use Node's Blob so gzip round-trip runs for real
    vi.stubGlobal("Blob", NodeBlob);
    try {
      // Default 310k PBKDF2 iterations + gzip compresses 5.3 MB repeated chars well under 5 MB!
      const encrypted = await encryptBackupSnapshot(
        oversizedSnapshot,
        "BigPass#2026",
      );
      expect(encrypted.kdf.iterations).toBe(310_000);
      expect(encrypted.compression).toBe("gzip");
      const serialized = JSON.stringify(encrypted);
      expect(serialized.length).toBeLessThan(5 * 1024 * 1024);

      const validateSpy = vi.spyOn(api, "validateBackupSnapshot");
      const restoreSpy = vi.spyOn(api, "restoreBackupSnapshot");

      render(
        <BackupRestoreSheet
          isOpen
          onClose={vi.fn()}
          token="test-token"
          onUnauthorized={vi.fn()}
        />,
      );

      await user.click(screen.getByRole("tab", { name: /Pulihkan Data/i }));
      const fileInput = screen.getByLabelText(/Pilih File Backup/i);
      const mockFile = new File([serialized], "big.monetra-backup", {
        type: "application/json",
      });
      Object.defineProperty(mockFile, "text", { value: async () => serialized });
      fireEvent.change(fileInput, { target: { files: [mockFile] } });

      await waitFor(() => {
        expect(
          screen.getByLabelText(/Kata Sandi \/ Kunci Pemulihan/i),
        ).toBeInTheDocument();
      });

      await user.type(
        screen.getByLabelText(/Kata Sandi \/ Kunci Pemulihan/i),
        "BigPass#2026",
      );
      await user.click(
        screen.getByRole("button", { name: /Buka & Periksa File Backup/i }),
      );

      await waitFor(() => {
        expect(screen.getByRole("alert")).toHaveTextContent(
          /melebihi batas maksimal pemulihan adalah 5 MB|Batas maksimal pemulihan adalah 5 MB/i,
        );
      });
      expect(validateSpy).not.toHaveBeenCalled();
      expect(restoreSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
