import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BackupRestoreSheet } from "../../components/BackupRestoreSheet";
import { FinancialDataProvider } from "../../context/FinancialDataContext";
import * as api from "../../lib/api";
import {
  BackupCryptoError,
  decryptBackupFile,
  encryptBackupSnapshot,
  generateRecoveryKey,
  parseEncryptedBackupEnvelope,
  type BackupSnapshot,
} from "../../lib/backupCrypto";
import { sanitizeExcelText } from "../../lib/excelReportBuilder";

vi.mock("../../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../lib/api")>(
    "../../lib/api",
  );
  return {
    ...actual,
    validateBackupSnapshot: vi.fn(),
  };
});

function buildFull12CollectionSnapshot(): BackupSnapshot {
  return {
    schemaVersion: 1,
    exportedAt: "2026-12-15T08:00:00.000Z",
    userPreferences: {
      defaultWalletId: "11111111-1111-4111-8111-111111111111",
      emergencyFundTargetMonths: 12,
    },
    counts: {
      wallets: 2,
      categories: 2,
      paymentAccounts: 1,
      savingsGoals: 1,
      budgets: 2,
      receivables: 1,
      debts: 2,
      transactions: 4,
      debtPayments: 1,
      walletReconciliations: 1,
      recurringBills: 2,
      recurringBillPayments: 2,
    },
    data: {
      wallets: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          name: "BCA",
          slug: "bca",
          type: "bank",
          initial_balance: 5_000_000,
          current_balance: 4_850_000,
          is_archived: false,
          is_emergency_fund: false,
        },
        {
          id: "22222222-2222-4222-8222-222222222222",
          name: "Dana Darurat",
          slug: "dana-darurat",
          type: "bank",
          initial_balance: 20_000_000,
          current_balance: 20_000_000,
          is_archived: false,
          is_emergency_fund: true,
        },
      ],
      categories: [
        { id: "c1", name: "Kopi Spesialti", slug: "kopi-spesialti", type: "expense" },
        { id: "c2", name: "Royalti", slug: "royalti", type: "income" },
      ],
      paymentAccounts: [
        { id: "pa-1", label: "BCA", accountNumber: "1234567890", accountName: "Bos", isDefault: true },
      ],
      savingsGoals: [
        { id: "sg-1", name: "Laptop", target_amount: 15_000_000, current_amount: 5_000_000, status: "active" },
      ],
      budgets: [
        { id: "b-1", category: "Makanan & Minuman", monthly_limit: 2_000_000 },
        { id: "b-2", category: "Tagihan", monthly_limit: 500_000 },
      ],
      receivables: [
        { id: "r-1", debtor_name: "Andi", total_amount: 75_000, paid_amount: 0, status: "unpaid" },
      ],
      debts: [
        { id: "d-1", direction: "payable", counterparty_name: "Budi", total_amount: 200_000, paid_amount: 50_000, status: "partial" },
        { id: "d-2", direction: "receivable", counterparty_name: "Citra", total_amount: 100_000, paid_amount: 0, status: "unpaid" },
      ],
      transactions: [
        { id: "t-1", type: "expense", amount: 55_000, description: "Spotify" },
        { id: "t-2", type: "expense", amount: 95_000, description: "Makan" },
        { id: "t-3", type: "transfer", amount: 100_000, description: "Transfer" },
        { id: "t-4", type: "adjustment", amount: 5_000, signed_delta: 5_000, description: "Penyesuaian" },
      ],
      debtPayments: [
        { id: "dp-1", debt_id: "d-1", wallet_id: "11111111-1111-4111-8111-111111111111", amount: 50_000 },
      ],
      walletReconciliations: [
        { id: "wr-1", wallet_id: "11111111-1111-4111-8111-111111111111", actual_balance: 4_850_000 },
      ],
      recurringBills: [
        { id: "rb-1", name: "Spotify", amount: 55_000, interval_months: 1, due_day: 15, next_due_date: "2027-01-15" },
        { id: "rb-2", name: "VPS", amount: 150_000, interval_months: 3, due_day: 30, next_due_date: "2027-03-30" },
      ],
      recurringBillPayments: [
        { id: "rbp-1", recurring_bill_id: "rb-1", cycle_due_date: "2026-12-15", amount_paid: 55_000 },
        { id: "rbp-2", recurring_bill_id: "rb-2", cycle_due_date: "2026-12-30", amount_paid: 150_000 },
      ],
    },
  };
}

describe("Stress Test 4 — E2EE Backup/Restore Full Cycle, Tamper Detection & Excel Formula Fuzzing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("runs repeated E2EE encrypt/decrypt cycles across all 12 collections with unique salt+IV, tamper rejection & whitespace passphrase rejection", async () => {
    const fullSnapshot = buildFull12CollectionSnapshot();
    const passphrase = "Monetra!Stress2026#Vault";
    const recoveryKey = generateRecoveryKey();
    expect(recoveryKey).toMatch(/^[a-f0-9]{64}$/);

    // 1. Whitespace-only passphrases MUST be rejected
    for (const badSecret of ["        ", "\t\t\t\t\t\t\t\t", "   \n   \r   "]) {
      await expect(
        encryptBackupSnapshot(fullSnapshot, badSecret, { iterations: 100_000, compress: false }),
      ).rejects.toThrow(BackupCryptoError);
    }

    // 2. Repeated encryptions produce unique random salts & IVs and round-trip 100% identically
    const enc1 = await encryptBackupSnapshot(fullSnapshot, passphrase, {
      iterations: 100_000,
      compress: false,
    });
    const enc2 = await encryptBackupSnapshot(fullSnapshot, passphrase, {
      iterations: 100_000,
      compress: false,
    });
    expect(enc1.kdf.salt).not.toBe(enc2.kdf.salt);
    expect(enc1.cipher.iv).not.toBe(enc2.cipher.iv);
    expect(enc1.ciphertext).not.toBe(enc2.ciphertext);

    const dec1 = await decryptBackupFile(enc1, passphrase);
    expect(dec1).toEqual(fullSnapshot);
    expect(dec1.data.recurringBills).toHaveLength(2);
    expect(dec1.data.recurringBillPayments).toHaveLength(2);
    expect(dec1.userPreferences.emergencyFundTargetMonths).toBe(12);

    // Recovery key 64-hex round-trip
    const encRec = await encryptBackupSnapshot(fullSnapshot, recoveryKey, {
      iterations: 100_000,
      compress: false,
    });
    const decRec = await decryptBackupFile(encRec, recoveryKey);
    expect(decRec).toEqual(fullSnapshot);

    // 3. Wrong passphrase MUST fail cleanly with INVALID_PASSPHRASE_OR_CORRUPTED
    await expect(
      decryptBackupFile(enc1, "WrongPassphrase#2026"),
    ).rejects.toMatchObject({ code: "INVALID_PASSPHRASE_OR_CORRUPTED" });

    // 4. 1-bit flip inside ciphertext MUST be rejected by AES-256-GCM authentication tag
    const ctBytes = Buffer.from(enc1.ciphertext, "base64");
    ctBytes[Math.floor(ctBytes.length / 2)] ^= 0x01;
    const tamperedCiphertext = {
      ...enc1,
      ciphertext: ctBytes.toString("base64"),
    };
    await expect(
      decryptBackupFile(tamperedCiphertext, passphrase),
    ).rejects.toMatchObject({ code: "INVALID_PASSPHRASE_OR_CORRUPTED" });

    // 5. Modified AAD MUST fail envelope / auth verification
    const tamperedAad = {
      ...enc1,
      cipher: { ...enc1.cipher, aad: "monetra-backup-v2" },
    };
    expect(() =>
      parseEncryptedBackupEnvelope(JSON.stringify(tamperedAad)),
    ).toThrow(BackupCryptoError);

    // 6. Modified plaintextSha256 MUST fail with CHECKSUM_MISMATCH
    const tamperedHash = {
      ...enc1,
      plaintextSha256: "f".repeat(64),
    };
    await expect(
      decryptBackupFile(tamperedHash, passphrase),
    ).rejects.toMatchObject({ code: "CHECKSUM_MISMATCH" });
  });

  it("renders all 12 collection diff rows cleanly in BackupRestoreSheet and omits legacy pre-040/041 warnings for v041 backups", async () => {
    const user = userEvent.setup();
    const fullSnapshot = buildFull12CollectionSnapshot();
    const encrypted = await encryptBackupSnapshot(fullSnapshot, "FullPass#2026", {
      iterations: 100_000,
      compress: false,
    });

    vi.mocked(api.validateBackupSnapshot).mockResolvedValue({
      valid: true,
      schemaVersion: 1,
      exportedAt: fullSnapshot.exportedAt,
      currentCounts: fullSnapshot.counts,
      backupCounts: fullSnapshot.counts,
      warnings: [],
    });

    render(
      <FinancialDataProvider>
        <BackupRestoreSheet
          isOpen
          onClose={vi.fn()}
          token="tok"
          onUnauthorized={vi.fn()}
        />
      </FinancialDataProvider>,
    );

    await user.click(screen.getByRole("tab", { name: /Pulihkan Data/i }));
    const fileInput = screen.getByLabelText(/Pilih File Backup/i) as HTMLInputElement;
    const file = new File([JSON.stringify(encrypted)], "full.monetra-backup", {
      type: "application/octet-stream",
    });
    Object.defineProperty(file, "text", {
      value: () => Promise.resolve(JSON.stringify(encrypted)),
    });
    await user.upload(fileInput, file);
    await user.type(
      screen.getByLabelText(/Kata Sandi \/ Kunci Pemulihan/i),
      "FullPass#2026",
    );
    await user.click(
      screen.getByRole("button", { name: /Buka & Periksa File Backup/i }),
    );

    await screen.findByText("Perbandingan Data");
    for (const label of [
      "Dompet",
      "Transaksi",
      "Utang & Piutang",
      "Cicilan Utang",
      "Anggaran",
      "Tagihan Rutin",
      "Riwayat Bayar Tagihan",
      "Kategori Kustom",
      "Piutang Talangan",
      "Rekening Tagihan",
      "Target Tabungan",
      "Riwayat Cek Saldo",
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    // Modern 041 snapshot must NOT show legacy pre-040/041 warning banner
    expect(screen.queryByTestId("restore-legacy-warnings")).not.toBeInTheDocument();
  });

  it("neutralizes 15+ Excel formula injection fuzz strings including leading whitespace, tabs, newlines & HYPERLINK", () => {
    const payloads = [
      '=HYPERLINK("http://evil.test","Klik")',
      ' =HYPERLINK("http://evil.test","Klik")',
      '   =SUM(A1:Z99)',
      '\n=1+1',
      '\r=1+1',
      '\r\n=CMD|\' /C calc\'!A0',
      '\t=IMPORTXML("http://evil.test","//a")',
      '+1+1',
      ' +2+2',
      '-1-1',
      '  -1-1',
      '@SUM(1,2)',
      '  @SUM(1,2)',
      '\tplain',
      '\nplain',
    ];
    for (const p of payloads) {
      const out = sanitizeExcelText(p);
      expect(out.startsWith("'"), `Failed to sanitize Excel payload: ${JSON.stringify(p)}`).toBe(true);
    }
    expect(sanitizeExcelText("Makan Siang Rp25.000")).toBe("Makan Siang Rp25.000");
  });
});
