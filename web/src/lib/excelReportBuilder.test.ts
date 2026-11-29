import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import {
  buildFinancialReportXlsxBuffer,
  type FinancialReportSnapshot,
  getExcelReportFileName,
  sanitizeExcelText,
} from "./excelReportBuilder";

function createRichFixture(): FinancialReportSnapshot {
  return {
    metadata: {
      generatedAtWib: "2026-10-31 20:00 WIB",
      periodLabel: "Oktober 2026",
      periodStartWib: "2026-10-01",
      periodEndWib: "2026-10-31",
      scope: "month",
      currency: "IDR",
      ledgerHealthy: true,
      totalDrift: 0,
    },
    summary: {
      totalLiquidBalance: 15_000_000,
      totalReceivable: 1_200_000,
      totalPayable: 3_000_000,
      netWorth: 13_200_000,
      periodIncome: 12_000_000,
      periodExpense: 4_500_000,
      netCashflow: 7_500_000,
      savingsRatePercent: 62.5,
      transactionCount: 3,
      expenseByCategory: [
        {
          categoryName: "Makanan",
          transactionCount: 2,
          amount: 4_500_000,
          percent: 100,
        },
      ],
    },
    wallets: [
      {
        id: "w-1",
        name: "BCA",
        type: "bank",
        isDefault: true,
        isArchived: false,
        initialBalance: 7_500_000,
        periodNetMutation: 7_500_000,
        currentBalance: 15_000_000,
        ledgerDrift: 0,
        updatedAtWib: "2026-10-31 19:00 WIB",
      },
      {
        id: "w-2",
        name: "Dompet Lama",
        type: "cash",
        isDefault: false,
        isArchived: true,
        initialBalance: 0,
        periodNetMutation: 0,
        currentBalance: 500_000,
        ledgerDrift: 0,
        updatedAtWib: "2026-09-01 10:00 WIB",
      },
    ],
    transactions: [
      {
        id: "tx-1",
        dateWib: "2026-10-05",
        timeWib: "09:00",
        type: "income",
        typeLabel: "Pemasukan",
        categoryName: "Gaji",
        description: "Gaji Oktober",
        walletName: "BCA",
        targetWalletName: null,
        amount: 12_000_000,
        signedDelta: 12_000_000,
        cashflowImpact: "Masuk",
        source: "web",
      },
      {
        id: "tx-2",
        dateWib: "2026-10-12",
        timeWib: "12:30",
        type: "expense",
        typeLabel: "Pengeluaran",
        categoryName: "Makanan",
        description: "=SUM(A1:A5)",
        walletName: "BCA",
        targetWalletName: null,
        amount: 4_500_000,
        signedDelta: -4_500_000,
        cashflowImpact: "Keluar",
        source: "whatsapp",
      },
      {
        id: "tx-3",
        dateWib: "2026-10-15",
        timeWib: "14:00",
        type: "transfer",
        typeLabel: "Transfer",
        categoryName: "Transfer",
        description: "Pindah dana",
        walletName: "BCA",
        targetWalletName: "Dompet Lama (Diarsipkan)",
        amount: 1_000_000,
        signedDelta: -1_000_000,
        cashflowImpact: "Netral",
        source: "web",
      },
    ],
    debts: [
      {
        id: "d-1",
        jenis: "Piutang",
        direction: "receivable",
        partyName: "=HYPERLINK(\"http://evil.test\")",
        status: "partial",
        statusLabel: "Cicilan",
        affectsWallet: false,
        principalAmount: 1_500_000,
        paidAmount: 300_000,
        remainingAmount: 1_200_000,
        dueDateWib: "2026-11-10",
        createdAtWib: "2026-10-10 10:00 WIB",
        note: "Split bill",
      },
      {
        id: "d-2",
        jenis: "Utang",
        direction: "payable",
        partyName: "Bank XYZ",
        status: "unpaid",
        statusLabel: "Belum Lunas",
        affectsWallet: true,
        principalAmount: 3_000_000,
        paidAmount: 0,
        remainingAmount: 3_000_000,
        dueDateWib: "2026-12-01",
        createdAtWib: "2026-10-02 08:00 WIB",
        note: null,
      },
    ],
    debtPayments: [
      {
        id: "dp-1",
        paidAtWib: "2026-10-20 11:00 WIB",
        jenis: "Piutang",
        partyName: "Teman A",
        walletName: "BCA",
        amount: 300_000,
        note: "Cicilan pertama",
      },
    ],
    budgets: [
      {
        id: "b-1",
        category: "Makanan",
        limit: 3_000_000,
        spent: 4_500_000,
        remaining: -1_500_000,
        usagePercent: 150,
        status: "Melebihi",
      },
    ],
    reconciliations: [
      {
        id: "r-1",
        reconciledAtWib: "2026-10-31 19:00 WIB",
        walletName: "BCA",
        recordedBalance: 15_000_000,
        actualBalance: 15_000_000,
        delta: 0,
        resolutionType: "matched",
        resolutionLabel: "Cocok (Tanpa Selisih)",
        note: "Rekonsiliasi akhir bulan",
      },
    ],
  };
}

describe("excelReportBuilder", () => {
  it("sanitizes spreadsheet formula injection prefixes", () => {
    expect(sanitizeExcelText("=SUM(A1:A5)")).toBe("'=SUM(A1:A5)");
    expect(sanitizeExcelText("+123")).toBe("'+123");
    expect(sanitizeExcelText("-123")).toBe("'-123");
    expect(sanitizeExcelText("@cmd")).toBe("'@cmd");
    expect(sanitizeExcelText("Makan siang")).toBe("Makan siang");
  });

  it("generates descriptive filenames for each period scope", () => {
    expect(
      getExcelReportFileName({
        generatedAtWib: "",
        periodLabel: "Oktober 2026",
        periodStartWib: "2026-10-01",
        periodEndWib: "2026-10-31",
        scope: "month",
        currency: "IDR",
        ledgerHealthy: true,
        totalDrift: 0,
      }),
    ).toBe("Monetra_Laporan_Keuangan_2026-10.xlsx");

    expect(
      getExcelReportFileName({
        generatedAtWib: "",
        periodLabel: "Custom",
        periodStartWib: "2026-10-01",
        periodEndWib: "2026-10-15",
        scope: "custom",
        currency: "IDR",
        ledgerHealthy: true,
        totalDrift: 0,
      }),
    ).toBe("Monetra_Laporan_Keuangan_2026-10-01_sd_2026-10-15.xlsx");

    expect(
      getExcelReportFileName({
        generatedAtWib: "",
        periodLabel: "Semua Waktu",
        periodStartWib: "2026-01-01",
        periodEndWib: "2026-10-31",
        scope: "all",
        currency: "IDR",
        ledgerHealthy: true,
        totalDrift: 0,
      }),
    ).toBe("Monetra_Laporan_Keuangan_Semua_Waktu.xlsx");
  });

  it("builds a valid 6-sheet .xlsx workbook with sanitized user text, live formulas, and IDR formats", async () => {
    const fixture = createRichFixture();
    const buffer = await buildFinancialReportXlsxBuffer(fixture);

    const parsedWb = new ExcelJS.Workbook();
    await parsedWb.xlsx.load(buffer);

    expect(parsedWb.worksheets.map((ws) => ws.name)).toEqual([
      "1. Ringkasan",
      "2. Dompet & Saldo",
      "3. Transaksi",
      "4. Utang & Piutang",
      "5. Anggaran",
      "6. Audit & Rekonsiliasi",
    ]);

    // Verify Sheet 1 KPI formula + cached result + Rupiah format
    const wsSummary = parsedWb.getWorksheet("1. Ringkasan")!;
    const netWorthCell = wsSummary.getCell("A5");
    expect(netWorthCell.value).toMatchObject({
      formula: "C5+E5-G5",
      result: 13_200_000,
    });
    expect(netWorthCell.numFmt).toContain("Rp");

    // Verify Sheet 3 formula-injection sanitization on description
    const wsTx = parsedWb.getWorksheet("3. Transaksi")!;
    const injectedDescCell = wsTx.getCell("F6");
    expect(injectedDescCell.value).toBe("'=SUM(A1:A5)");
    expect(typeof injectedDescCell.value).toBe("string");

    // Verify Sheet 3 column widths are adequate to prevent "###"
    expect(wsTx.getColumn(10).width).toBeGreaterThanOrEqual(18);
    expect(wsTx.getColumn(11).width).toBeGreaterThanOrEqual(19);

    // Verify Sheet 4 remaining debt formula & affects_wallet=false inclusion
    const wsDebts = parsedWb.getWorksheet("4. Utang & Piutang")!;
    expect(wsDebts.getCell("C6").value).toBe(
      "'=HYPERLINK(\"http://evil.test\")",
    );
    expect(wsDebts.getCell("E6").value).toBe("Tidak (Catatan Saja)");
    expect(wsDebts.getCell("H6").value).toMatchObject({
      formula: "MAX(0,F6-G6)",
      result: 1_200_000,
    });

    // Verify Sheet 5 budget >100% status
    const wsBudgets = parsedWb.getWorksheet("5. Anggaran")!;
    expect(wsBudgets.getCell("G5").value).toBe("Melebihi Batas");
  });

  it("handles empty transactions/debts/budgets/reconciliations gracefully without corrupting workbook", async () => {
    const emptyFixture: FinancialReportSnapshot = {
      metadata: {
        generatedAtWib: "2026-10-31 20:00 WIB",
        periodLabel: "Oktober 2026",
        periodStartWib: "2026-10-01",
        periodEndWib: "2026-10-31",
        scope: "month",
        currency: "IDR",
        ledgerHealthy: true,
        totalDrift: 0,
      },
      summary: {
        totalLiquidBalance: 0,
        totalReceivable: 0,
        totalPayable: 0,
        netWorth: 0,
        periodIncome: 0,
        periodExpense: 0,
        netCashflow: 0,
        savingsRatePercent: null,
        transactionCount: 0,
        expenseByCategory: [],
      },
      wallets: [],
      transactions: [],
      debts: [],
      debtPayments: [],
      budgets: [],
      reconciliations: [],
    };

    const buffer = await buildFinancialReportXlsxBuffer(emptyFixture);
    const parsedWb = new ExcelJS.Workbook();
    await parsedWb.xlsx.load(buffer);
    expect(parsedWb.worksheets).toHaveLength(6);
    expect(parsedWb.getWorksheet("3. Transaksi")!.getCell("A5").value).toBe(
      "Belum ada transaksi aktif pada periode yang dipilih.",
    );
  });
});
