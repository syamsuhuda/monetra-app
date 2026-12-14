import type ExcelJS from 'exceljs';

export interface FinancialReportSnapshot {
  metadata: {
    generatedAtWib: string;
    periodLabel: string;
    periodStartWib: string;
    periodEndWib: string;
    scope: 'month' | 'custom' | 'all';
    currency: 'IDR';
    ledgerHealthy: boolean;
    totalDrift: number;
  };
  summary: {
    totalLiquidBalance: number;
    totalReceivable: number;
    totalPayable: number;
    netWorth: number;
    periodIncome: number;
    periodExpense: number;
    netCashflow: number;
    savingsRatePercent: number | null;
    transactionCount: number;
    expenseByCategory: Array<{
      categoryName: string;
      transactionCount: number;
      amount: number;
      percent: number;
    }>;
  };
  wallets: Array<{
    id: string;
    name: string;
    type: string;
    isDefault: boolean;
    isArchived: boolean;
    initialBalance: number;
    periodNetMutation: number;
    currentBalance: number;
    ledgerDrift: number;
    updatedAtWib: string;
  }>;
  transactions: Array<{
    id: string;
    dateWib: string;
    timeWib: string;
    type: string;
    typeLabel: string;
    categoryName: string;
    description: string;
    walletName: string;
    targetWalletName: string | null;
    amount: number;
    signedDelta: number;
    cashflowImpact: 'Masuk' | 'Keluar' | 'Netral';
    source: string;
  }>;
  debts: Array<{
    id: string;
    jenis: 'Utang' | 'Piutang';
    direction: 'payable' | 'receivable';
    partyName: string;
    status: string;
    statusLabel: string;
    affectsWallet: boolean;
    principalAmount: number;
    paidAmount: number;
    remainingAmount: number;
    dueDateWib: string | null;
    createdAtWib: string;
    note: string | null;
  }>;
  debtPayments: Array<{
    id: string;
    paidAtWib: string;
    jenis: 'Utang' | 'Piutang';
    partyName: string;
    walletName: string;
    amount: number;
    note: string | null;
  }>;
  budgets: Array<{
    id: string;
    category: string;
    limit: number;
    spent: number;
    remaining: number;
    usagePercent: number;
    status: 'Aman' | 'Waspada' | 'Melebihi';
  }>;
  reconciliations: Array<{
    id: string;
    reconciledAtWib: string;
    walletName: string;
    recordedBalance: number;
    actualBalance: number;
    delta: number;
    resolutionType: string;
    resolutionLabel: string;
    note: string | null;
  }>;
}

const FONT_NAME = 'Calibri';

const COLORS = {
  primaryHeaderFill: 'FF065F46',
  subHeaderFill: 'FF0F766E',
  softMintFill: 'FFD1FAE5',
  softMintText: 'FF064E3B',
  kpiMintFill: 'FFECFDF5',
  kpiMintBorder: 'FF6EE7B7',
  kpiSlateFill: 'FFF8FAFC',
  kpiSlateBorder: 'FFCBD5E1',
  kpiRoseFill: 'FFFFF1F2',
  kpiRoseBorder: 'FFFECDD3',
  kpiAmberFill: 'FFFFFBEB',
  kpiAmberBorder: 'FFFDE68A',
  zebraEvenFill: 'FFF8FAFC',
  white: 'FFFFFFFF',
  borderThin: 'FFCBD5E1',
  totalBorder: 'FF065F46',
  textPositive: 'FF047857',
  textNegative: 'FFBE123C',
  textInfo: 'FF1D4ED8',
  textWarning: 'FFB45309',
  textPrimary: 'FF0F172A',
  textSecondary: 'FF64748B',
  badgeSuccessFill: 'FFDCFCE7',
  badgeWarningFill: 'FFFEF3C7',
  badgeDangerFill: 'FFFFE4E6',
} as const;

const NUM_FMT_IDR = '"Rp "#,##0;-"Rp "#,##0;"Rp 0"';
const NUM_FMT_IDR_SIGNED = '+"Rp "#,##0;-"Rp "#,##0;"Rp 0"';
const NUM_FMT_PERCENT = '0.0%';

const FORMULA_PREFIX_REGEX = /^[\t\r\n]|^\s*[=+\-@]/;

/**
 * Sanitizes user-supplied text to prevent spreadsheet formula injection
 * when opened in Microsoft Excel, LibreOffice Calc, or Google Sheets.
 */
export function sanitizeExcelText(value: string | null | undefined): string {
  const raw = value === null || value === undefined ? '' : String(value);
  if (raw.length === 0) return '';
  if (FORMULA_PREFIX_REGEX.test(raw)) {
    return `'${raw}`;
  }
  return raw;
}

export function getExcelReportFileName(
  metadata: FinancialReportSnapshot['metadata']
): string {
  if (metadata.scope === 'month') {
    const ym = metadata.periodStartWib.slice(0, 7);
    return `Monetra_Laporan_Keuangan_${ym}.xlsx`;
  }
  if (metadata.scope === 'custom') {
    return `Monetra_Laporan_Keuangan_${metadata.periodStartWib}_sd_${metadata.periodEndWib}.xlsx`;
  }
  return 'Monetra_Laporan_Keuangan_Semua_Waktu.xlsx';
}

function thinBorder(argb: string = COLORS.borderThin): Partial<ExcelJS.Borders> {
  return {
    top: { style: 'thin', color: { argb } },
    left: { style: 'thin', color: { argb } },
    bottom: { style: 'thin', color: { argb } },
    right: { style: 'thin', color: { argb } },
  };
}

function accountingTotalBorder(): Partial<ExcelJS.Borders> {
  return {
    top: { style: 'thin', color: { argb: COLORS.totalBorder } },
    bottom: { style: 'double', color: { argb: COLORS.totalBorder } },
    left: { style: 'thin', color: { argb: COLORS.borderThin } },
    right: { style: 'thin', color: { argb: COLORS.borderThin } },
  };
}

function applyBanner(
  ws: ExcelJS.Worksheet,
  lastColLetter: string,
  title: string,
  subtitle: string
): void {
  ws.mergeCells(`A1:${lastColLetter}1`);
  const titleCell = ws.getCell('A1');
  titleCell.value = title;
  titleCell.font = {
    name: FONT_NAME,
    size: 14,
    bold: true,
    color: { argb: COLORS.white },
  };
  titleCell.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: COLORS.primaryHeaderFill },
  };
  titleCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  ws.getRow(1).height = 30;

  ws.mergeCells(`A2:${lastColLetter}2`);
  const subCell = ws.getCell('A2');
  subCell.value = subtitle;
  subCell.font = {
    name: FONT_NAME,
    size: 10,
    italic: true,
    color: { argb: COLORS.softMintText },
  };
  subCell.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: COLORS.softMintFill },
  };
  subCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  ws.getRow(2).height = 22;
}

function styleTableHeaderRow(row: ExcelJS.Row, colCount: number): void {
  row.height = 29;
  for (let c = 1; c <= colCount; c++) {
    const cell = row.getCell(c);
    cell.font = {
      name: FONT_NAME,
      size: 10,
      bold: true,
      color: { argb: COLORS.white },
    };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: COLORS.subHeaderFill },
    };
    cell.alignment = {
      vertical: 'middle',
      horizontal: 'center',
      wrapText: true,
    };
    cell.border = thinBorder(COLORS.primaryHeaderFill);
  }
}

function styleDataRow(
  row: ExcelJS.Row,
  colCount: number,
  isEven: boolean,
  options?: { italic?: boolean; muted?: boolean }
): void {
  row.height = 22;
  const bg = isEven ? COLORS.zebraEvenFill : COLORS.white;
  for (let c = 1; c <= colCount; c++) {
    const cell = row.getCell(c);
    cell.font = {
      name: FONT_NAME,
      size: 10,
      italic: options?.italic ?? false,
      color: {
        argb: options?.muted ? COLORS.textSecondary : COLORS.textPrimary,
      },
    };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: bg },
    };
    cell.alignment = { vertical: 'middle' };
    cell.border = thinBorder();
  }
}

function styleTotalRow(row: ExcelJS.Row, colCount: number): void {
  row.height = 25;
  for (let c = 1; c <= colCount; c++) {
    const cell = row.getCell(c);
    cell.font = {
      name: FONT_NAME,
      size: 10,
      bold: true,
      color: { argb: COLORS.softMintText },
    };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: COLORS.kpiMintFill },
    };
    cell.alignment = { vertical: 'middle' };
    cell.border = accountingTotalBorder();
  }
}

function configurePrintSetup(ws: ExcelJS.Worksheet): void {
  ws.pageSetup = {
    orientation: 'landscape',
    paperSize: 9, // A4
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    margins: {
      left: 0.35,
      right: 0.35,
      top: 0.4,
      bottom: 0.4,
      header: 0.2,
      footer: 0.2,
    },
  };
}

function autoFitColumns(
  ws: ExcelJS.Worksheet,
  columnRules: Array<{ min: number; max: number; wrap?: boolean }>
): void {
  for (let colIdx = 1; colIdx <= columnRules.length; colIdx++) {
    const rule = columnRules[colIdx - 1];
    let maxLen = rule.min;
    const col = ws.getColumn(colIdx);

    col.eachCell({ includeEmpty: false }, (cell, rowNumber) => {
      // Skip wide merged banner rows (rows 1-2)
      if (rowNumber <= 2) return;
      if (cell.isMerged) return;

      let textLen = 0;
      const val = cell.value;
      if (typeof val === 'string') {
        textLen = val.length;
      } else if (typeof val === 'number') {
        // Approximate formatted IDR/number width
        textLen = val.toLocaleString('en-US').length + 5;
      } else if (
        val &&
        typeof val === 'object' &&
        'result' in val &&
        val.result !== undefined
      ) {
        const res = val.result;
        textLen =
          typeof res === 'number'
            ? res.toLocaleString('en-US').length + 5
            : String(res).length;
      }

      if (textLen + 3 > maxLen) {
        maxLen = textLen + 3;
      }

      if (rule.wrap) {
        cell.alignment = {
          ...(cell.alignment ?? {}),
          wrapText: true,
          vertical: 'middle',
        };
      }
    });

    col.width = Math.min(Math.max(maxLen, rule.min), rule.max);
  }
}

function buildProportionalBar(percent: number): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * 10);
  return `${'█'.repeat(filled)}${'░'.repeat(10 - filled)}`;
}

function writeKpiCard(
  ws: ExcelJS.Worksheet,
  startCol: string,
  endCol: string,
  label: string,
  value: ExcelJS.CellValue,
  numFmt: string,
  palette: { fill: string; border: string; valueColor: string }
): void {
  ws.mergeCells(`${startCol}4:${endCol}4`);
  ws.mergeCells(`${startCol}5:${endCol}5`);

  const labelCell = ws.getCell(`${startCol}4`);
  labelCell.value = label;
  labelCell.font = {
    name: FONT_NAME,
    size: 9,
    bold: true,
    color: { argb: COLORS.textSecondary },
  };
  labelCell.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: palette.fill },
  };
  labelCell.alignment = { vertical: 'middle', horizontal: 'center' };
  labelCell.border = {
    top: { style: 'medium', color: { argb: palette.border } },
    left: { style: 'thin', color: { argb: palette.border } },
    right: { style: 'thin', color: { argb: palette.border } },
  };

  const valCell = ws.getCell(`${startCol}5`);
  valCell.value = value;
  valCell.numFmt = numFmt;
  valCell.font = {
    name: FONT_NAME,
    size: 14,
    bold: true,
    color: { argb: palette.valueColor },
  };
  valCell.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: palette.fill },
  };
  valCell.alignment = { vertical: 'middle', horizontal: 'center' };
  valCell.border = {
    bottom: { style: 'medium', color: { argb: palette.border } },
    left: { style: 'thin', color: { argb: palette.border } },
    right: { style: 'thin', color: { argb: palette.border } },
  };
}

export async function buildFinancialReportWorkbook(
  snapshot: FinancialReportSnapshot
): Promise<ExcelJS.Workbook> {
  const ExcelJSModule = await import('exceljs');
  const ExcelJSCtor =
    (ExcelJSModule as unknown as { default?: typeof ExcelJS }).default ??
    (ExcelJSModule as unknown as typeof ExcelJS);

  const wb = new ExcelJSCtor.Workbook();
  wb.creator = 'Monetra Personal Finance';
  wb.created = new Date();
  wb.modified = new Date();

  const { metadata, summary } = snapshot;

  // =========================================================================
  // Create all 6 worksheets in exact order
  // =========================================================================
  const wsSummary = wb.addWorksheet('1. Ringkasan', {
    properties: { tabColor: { argb: 'FF059669' } },
    views: [{ showGridLines: false }],
  });
  const wsWallets = wb.addWorksheet('2. Dompet & Saldo', {
    properties: { tabColor: { argb: 'FF0D9488' } },
    views: [{ state: 'frozen', ySplit: 4 }],
  });
  const wsTx = wb.addWorksheet('3. Transaksi', {
    properties: { tabColor: { argb: 'FF2563EB' } },
    views: [{ state: 'frozen', ySplit: 4 }],
  });
  const wsDebts = wb.addWorksheet('4. Utang & Piutang', {
    properties: { tabColor: { argb: 'FFD97706' } },
    views: [{ state: 'frozen', ySplit: 5 }],
  });
  const wsBudgets = wb.addWorksheet('5. Anggaran', {
    properties: { tabColor: { argb: 'FF4F46E5' } },
    views: [{ state: 'frozen', ySplit: 4 }],
  });
  const wsAudit = wb.addWorksheet('6. Audit & Rekonsiliasi', {
    properties: { tabColor: { argb: 'FF475569' } },
    views: [{ state: 'frozen', ySplit: 4 }],
  });

  // =========================================================================
  // SHEET 2: 2. Dompet & Saldo (build early to know exact formula rows)
  // =========================================================================
  applyBanner(
    wsWallets,
    'H',
    'POSISI DOMPET & SALDO — MONETRA',
    `Periode: ${metadata.periodLabel} (${metadata.periodStartWib} s.d. ${metadata.periodEndWib}) | Dicetak: ${metadata.generatedAtWib}`
  );

  const walletHeaderRow = wsWallets.getRow(4);
  walletHeaderRow.values = [
    'No',
    'Nama Dompet',
    'Status',
    'Saldo Awal',
    'Mutasi Periode',
    'Saldo Saat Ini',
    'Status Ledger (Drift)',
    'Terakhir Diperbarui (WIB)',
  ];
  styleTableHeaderRow(walletHeaderRow, 8);
  wsWallets.autoFilter = 'A4:H4';

  const walletStartRow = 5;
  let walletRowIdx = walletStartRow;

  if (snapshot.wallets.length === 0) {
    const emptyRow = wsWallets.getRow(walletRowIdx++);
    wsWallets.mergeCells(`A${emptyRow.number}:H${emptyRow.number}`);
    emptyRow.getCell(1).value = 'Belum ada dompet tercatat.';
    emptyRow.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
    styleDataRow(emptyRow, 8, false, { italic: true, muted: true });
  } else {
    snapshot.wallets.forEach((w, idx) => {
      const r = wsWallets.getRow(walletRowIdx++);
      const statusText = w.isArchived ? 'Diarsipkan' : 'Aktif';
      const displayName = w.isDefault ? `${w.name} (Utama)` : w.name;
      const driftLabel =
        w.ledgerDrift === 0
          ? 'Sehat (Rp 0)'
          : `Drift ${w.ledgerDrift < 0 ? '-' : ''}Rp ${Math.abs(Math.round(w.ledgerDrift)).toLocaleString('id-ID')}`;

      r.values = [
        idx + 1,
        sanitizeExcelText(displayName),
        statusText,
        w.initialBalance,
        w.periodNetMutation,
        w.currentBalance,
        driftLabel,
        w.updatedAtWib,
      ];
      styleDataRow(r, 8, idx % 2 === 1, {
        italic: w.isArchived,
        muted: w.isArchived,
      });

      r.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(3).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(4).numFmt = NUM_FMT_IDR;
      r.getCell(5).numFmt = NUM_FMT_IDR_SIGNED;
      r.getCell(6).numFmt = NUM_FMT_IDR;
      r.getCell(6).font = {
        ...r.getCell(6).font,
        bold: !w.isArchived,
        color: {
          argb: w.isArchived
            ? COLORS.textSecondary
            : w.currentBalance >= 0
              ? COLORS.textPrimary
              : COLORS.textNegative,
        },
      };
      r.getCell(5).font = {
        ...r.getCell(5).font,
        color: {
          argb:
            w.periodNetMutation > 0
              ? COLORS.textPositive
              : w.periodNetMutation < 0
                ? COLORS.textNegative
                : COLORS.textSecondary,
        },
      };
      r.getCell(7).font = {
        ...r.getCell(7).font,
        bold: true,
        color: {
          argb: w.ledgerDrift === 0 ? COLORS.textPositive : COLORS.textNegative,
        },
      };
    });
  }

  const walletEndRow = Math.max(walletStartRow, walletRowIdx - 1);
  const walletActiveTotalRow = walletRowIdx++;
  const totalWalletRow = wsWallets.getRow(walletActiveTotalRow);
  const hasWallets = snapshot.wallets.length > 0;

  totalWalletRow.values = [
    '',
    'TOTAL SALDO DOMPET AKTIF',
    'Aktif',
    hasWallets
      ? {
          formula: `SUMIF(C${walletStartRow}:C${walletEndRow},"Aktif",D${walletStartRow}:D${walletEndRow})`,
          result: snapshot.wallets
            .filter((w) => !w.isArchived)
            .reduce((s, w) => s + w.initialBalance, 0),
        }
      : 0,
    hasWallets
      ? {
          formula: `SUMIF(C${walletStartRow}:C${walletEndRow},"Aktif",E${walletStartRow}:E${walletEndRow})`,
          result: snapshot.wallets
            .filter((w) => !w.isArchived)
            .reduce((s, w) => s + w.periodNetMutation, 0),
        }
      : 0,
    hasWallets
      ? {
          formula: `SUMIF(C${walletStartRow}:C${walletEndRow},"Aktif",F${walletStartRow}:F${walletEndRow})`,
          result: summary.totalLiquidBalance,
        }
      : 0,
    metadata.ledgerHealthy ? 'Semua Sehat' : `Total Drift Rp ${Math.round(metadata.totalDrift).toLocaleString('id-ID')}`,
    '',
  ];
  styleTotalRow(totalWalletRow, 8);
  totalWalletRow.getCell(4).numFmt = NUM_FMT_IDR;
  totalWalletRow.getCell(5).numFmt = NUM_FMT_IDR_SIGNED;
  totalWalletRow.getCell(6).numFmt = NUM_FMT_IDR;
  totalWalletRow.getCell(3).alignment = { vertical: 'middle', horizontal: 'center' };

  autoFitColumns(wsWallets, [
    { min: 6, max: 8 },
    { min: 22, max: 32 },
    { min: 13, max: 16 },
    { min: 18, max: 22 },
    { min: 18, max: 22 },
    { min: 18, max: 22 },
    { min: 18, max: 24 },
    { min: 21, max: 25 },
  ]);
  configurePrintSetup(wsWallets);

  // =========================================================================
  // SHEET 3: 3. Transaksi
  // =========================================================================
  applyBanner(
    wsTx,
    'L',
    'RIWAYAT TRANSAKSI — MONETRA',
    `Periode: ${metadata.periodLabel} (${metadata.periodStartWib} s.d. ${metadata.periodEndWib}) | Total Catatan: ${snapshot.transactions.length} | Dicetak: ${metadata.generatedAtWib}`
  );

  const txHeaderRow = wsTx.getRow(4);
  txHeaderRow.values = [
    'No',
    'Tanggal (WIB)',
    'Jam (WIB)',
    'Tipe',
    'Kategori',
    'Deskripsi / Catatan',
    'Dompet Asal',
    'Dompet Tujuan',
    'Arus Kas',
    'Nominal (Rp)',
    'Dampak Saldo (+/-)',
    'Sumber',
  ];
  styleTableHeaderRow(txHeaderRow, 12);
  wsTx.autoFilter = 'A4:L4';

  const txStartRow = 5;
  let txRowIdx = txStartRow;

  if (snapshot.transactions.length === 0) {
    const emptyTxRow = wsTx.getRow(txRowIdx++);
    wsTx.mergeCells(`A${emptyTxRow.number}:L${emptyTxRow.number}`);
    emptyTxRow.getCell(1).value =
      'Belum ada transaksi aktif pada periode yang dipilih.';
    emptyTxRow.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
    styleDataRow(emptyTxRow, 12, false, { italic: true, muted: true });
  } else {
    snapshot.transactions.forEach((tx, idx) => {
      const r = wsTx.getRow(txRowIdx++);
      r.values = [
        idx + 1,
        tx.dateWib,
        tx.timeWib,
        tx.typeLabel,
        sanitizeExcelText(tx.categoryName),
        sanitizeExcelText(tx.description),
        sanitizeExcelText(tx.walletName),
        tx.targetWalletName ? sanitizeExcelText(tx.targetWalletName) : '-',
        tx.cashflowImpact,
        tx.amount,
        tx.signedDelta,
        tx.source,
      ];
      styleDataRow(r, 12, idx % 2 === 1);

      r.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(2).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(3).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(4).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(9).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(10).numFmt = NUM_FMT_IDR;
      r.getCell(11).numFmt = NUM_FMT_IDR_SIGNED;
      r.getCell(12).alignment = { vertical: 'middle', horizontal: 'center' };

      const typeColor =
        tx.type === 'income'
          ? COLORS.textPositive
          : tx.type === 'expense'
            ? COLORS.textNegative
            : tx.type === 'transfer'
              ? COLORS.textInfo
              : tx.type === 'talangan' || tx.type === 'pelunasan'
                ? COLORS.textWarning
                : COLORS.subHeaderFill;

      r.getCell(4).font = {
        ...r.getCell(4).font,
        bold: true,
        color: { argb: typeColor },
      };

      const deltaColor =
        tx.signedDelta > 0
          ? COLORS.textPositive
          : tx.signedDelta < 0
            ? COLORS.textNegative
            : COLORS.textSecondary;

      r.getCell(11).font = {
        ...r.getCell(11).font,
        bold: true,
        color: { argb: deltaColor },
      };
    });
  }

  const txEndRow = Math.max(txStartRow, txRowIdx - 1);
  const hasTx = snapshot.transactions.length > 0;
  txRowIdx += 1; // blank separator

  const txIncomeSumRow = wsTx.getRow(txRowIdx++);
  txIncomeSumRow.values = [
    '',
    '',
    '',
    '',
    '',
    'TOTAL PEMASUKAN MURNI (Cashflow Purity)',
    '',
    '',
    'Masuk',
    hasTx
      ? {
          formula: `SUMIF(D${txStartRow}:D${txEndRow},"Pemasukan",J${txStartRow}:J${txEndRow})`,
          result: summary.periodIncome,
        }
      : 0,
    '',
    '',
  ];
  styleTotalRow(txIncomeSumRow, 12);
  txIncomeSumRow.getCell(10).numFmt = NUM_FMT_IDR;
  txIncomeSumRow.getCell(10).font = {
    ...txIncomeSumRow.getCell(10).font,
    color: { argb: COLORS.textPositive },
  };

  const txExpenseSumRow = wsTx.getRow(txRowIdx++);
  txExpenseSumRow.values = [
    '',
    '',
    '',
    '',
    '',
    'TOTAL PENGELUARAN MURNI (Cashflow Purity)',
    '',
    '',
    'Keluar',
    hasTx
      ? {
          formula: `SUMIF(D${txStartRow}:D${txEndRow},"Pengeluaran",J${txStartRow}:J${txEndRow})`,
          result: summary.periodExpense,
        }
      : 0,
    '',
    '',
  ];
  styleTotalRow(txExpenseSumRow, 12);
  txExpenseSumRow.getCell(10).numFmt = NUM_FMT_IDR;
  txExpenseSumRow.getCell(10).font = {
    ...txExpenseSumRow.getCell(10).font,
    color: { argb: COLORS.textNegative },
  };

  const txNetMutationRow = wsTx.getRow(txRowIdx++);
  const totalNetMutation = snapshot.transactions.reduce(
    (s, t) => s + t.signedDelta,
    0
  );
  txNetMutationRow.values = [
    '',
    '',
    '',
    '',
    '',
    'NET MUTASI SALDO SELURUH TRANSAKSI PERIODE',
    '',
    '',
    'Netral/Total',
    '',
    hasTx
      ? {
          formula: `SUM(K${txStartRow}:K${txEndRow})`,
          result: totalNetMutation,
        }
      : 0,
    '',
  ];
  styleTotalRow(txNetMutationRow, 12);
  txNetMutationRow.getCell(11).numFmt = NUM_FMT_IDR_SIGNED;

  autoFitColumns(wsTx, [
    { min: 6, max: 7 },
    { min: 13, max: 15 },
    { min: 10, max: 12 },
    { min: 14, max: 16 },
    { min: 16, max: 22 },
    { min: 26, max: 42, wrap: true },
    { min: 18, max: 26 },
    { min: 18, max: 26 },
    { min: 11, max: 13 },
    { min: 18, max: 22 },
    { min: 19, max: 23 },
    { min: 11, max: 14 },
  ]);
  configurePrintSetup(wsTx);

  // =========================================================================
  // SHEET 4: 4. Utang & Piutang
  // =========================================================================
  applyBanner(
    wsDebts,
    'K',
    'DAFTAR UTANG, PIUTANG & RIWAYAT CICILAN — MONETRA',
    `Status per: ${metadata.generatedAtWib} | Mencakup catatan affects_wallet = true maupun false`
  );

  wsDebts.mergeCells('A4:K4');
  const secADebts = wsDebts.getCell('A4');
  secADebts.value = 'SEKSI A — DAFTAR UTANG & PIUTANG (AKTIF & LUNAS)';
  secADebts.font = {
    name: FONT_NAME,
    size: 10,
    bold: true,
    color: { argb: COLORS.softMintText },
  };
  secADebts.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: COLORS.kpiMintFill },
  };
  secADebts.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  wsDebts.getRow(4).height = 23;

  const debtHeaderRow = wsDebts.getRow(5);
  debtHeaderRow.values = [
    'No',
    'Jenis',
    'Nama Pihak',
    'Status',
    'Pengaruh Saldo Dompet',
    'Nominal Pokok',
    'Sudah Dibayar',
    'Sisa Tanggungan',
    'Jatuh Tempo',
    'Tgl Catat (WIB)',
    'Catatan',
  ];
  styleTableHeaderRow(debtHeaderRow, 11);

  const debtStartRow = 6;
  let debtRowIdx = debtStartRow;

  if (snapshot.debts.length === 0) {
    const emptyDebtRow = wsDebts.getRow(debtRowIdx++);
    wsDebts.mergeCells(`A${emptyDebtRow.number}:K${emptyDebtRow.number}`);
    emptyDebtRow.getCell(1).value = 'Belum ada catatan utang maupun piutang.';
    emptyDebtRow.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
    styleDataRow(emptyDebtRow, 11, false, { italic: true, muted: true });
  } else {
    snapshot.debts.forEach((d, idx) => {
      const r = wsDebts.getRow(debtRowIdx++);
      r.values = [
        idx + 1,
        d.jenis,
        sanitizeExcelText(d.partyName),
        d.statusLabel,
        d.affectsWallet ? 'Ya (Memengaruhi Saldo)' : 'Tidak (Catatan Saja)',
        d.principalAmount,
        d.paidAmount,
        {
          formula: `MAX(0,F${r.number}-G${r.number})`,
          result: d.remainingAmount,
        },
        d.dueDateWib ?? '-',
        d.createdAtWib,
        sanitizeExcelText(d.note ?? '-'),
      ];
      styleDataRow(r, 11, idx % 2 === 1, {
        muted: d.status === 'paid',
      });

      r.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(2).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(2).font = {
        ...r.getCell(2).font,
        bold: true,
        color: {
          argb:
            d.jenis === 'Piutang' ? COLORS.textWarning : COLORS.textNegative,
        },
      };
      r.getCell(4).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(4).font = {
        ...r.getCell(4).font,
        bold: true,
        color: {
          argb:
            d.status === 'paid' ? COLORS.textPositive : COLORS.textWarning,
        },
      };
      r.getCell(6).numFmt = NUM_FMT_IDR;
      r.getCell(7).numFmt = NUM_FMT_IDR;
      r.getCell(8).numFmt = NUM_FMT_IDR;
      r.getCell(8).font = {
        ...r.getCell(8).font,
        bold: true,
      };
      r.getCell(9).alignment = { vertical: 'middle', horizontal: 'center' };
    });
  }

  const debtEndRow = Math.max(debtStartRow, debtRowIdx - 1);
  const hasDebts = snapshot.debts.length > 0;

  const receivableTotalRowNum = debtRowIdx++;
  const receivableTotalRow = wsDebts.getRow(receivableTotalRowNum);
  receivableTotalRow.values = [
    '',
    'Piutang',
    'TOTAL SISA PIUTANG AKTIF (Hak Tagih)',
    '',
    '',
    '',
    '',
    hasDebts
      ? {
          formula: `SUMIFS(H${debtStartRow}:H${debtEndRow},B${debtStartRow}:B${debtEndRow},"Piutang",D${debtStartRow}:D${debtEndRow},"<>Lunas")`,
          result: summary.totalReceivable,
        }
      : 0,
    '',
    '',
    '',
  ];
  styleTotalRow(receivableTotalRow, 11);
  receivableTotalRow.getCell(8).numFmt = NUM_FMT_IDR;
  receivableTotalRow.getCell(8).font = {
    ...receivableTotalRow.getCell(8).font,
    color: { argb: COLORS.textWarning },
  };

  const payableTotalRowNum = debtRowIdx++;
  const payableTotalRow = wsDebts.getRow(payableTotalRowNum);
  payableTotalRow.values = [
    '',
    'Utang',
    'TOTAL SISA UTANG AKTIF (Kewajiban)',
    '',
    '',
    '',
    '',
    hasDebts
      ? {
          formula: `SUMIFS(H${debtStartRow}:H${debtEndRow},B${debtStartRow}:B${debtEndRow},"Utang",D${debtStartRow}:D${debtEndRow},"<>Lunas")`,
          result: summary.totalPayable,
        }
      : 0,
    '',
    '',
    '',
  ];
  styleTotalRow(payableTotalRow, 11);
  payableTotalRow.getCell(8).numFmt = NUM_FMT_IDR;
  payableTotalRow.getCell(8).font = {
    ...payableTotalRow.getCell(8).font,
    color: { argb: COLORS.textNegative },
  };

  // 2 blank rows before Seksi B
  debtRowIdx += 2;
  const secBRowNum = debtRowIdx++;
  wsDebts.mergeCells(`A${secBRowNum}:K${secBRowNum}`);
  const secBHeader = wsDebts.getCell(`A${secBRowNum}`);
  secBHeader.value =
    'SEKSI B — RIWAYAT PEMBAYARAN & CICILAN (DEBT PAYMENTS)';
  secBHeader.font = {
    name: FONT_NAME,
    size: 10,
    bold: true,
    color: { argb: COLORS.softMintText },
  };
  secBHeader.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: COLORS.kpiMintFill },
  };
  secBHeader.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  wsDebts.getRow(secBRowNum).height = 23;

  const dpHeaderRow = wsDebts.getRow(debtRowIdx++);
  dpHeaderRow.values = [
    'No',
    'Tanggal (WIB)',
    'Jenis',
    'Nama Pihak',
    'Dompet',
    'Nominal Cicilan',
    'Catatan',
  ];
  styleTableHeaderRow(dpHeaderRow, 7);

  if (snapshot.debtPayments.length === 0) {
    const emptyDpRow = wsDebts.getRow(debtRowIdx++);
    wsDebts.mergeCells(`A${emptyDpRow.number}:G${emptyDpRow.number}`);
    emptyDpRow.getCell(1).value =
      'Belum ada riwayat pembayaran/cicilan pada periode ini.';
    emptyDpRow.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
    styleDataRow(emptyDpRow, 7, false, { italic: true, muted: true });
  } else {
    snapshot.debtPayments.forEach((dp, idx) => {
      const r = wsDebts.getRow(debtRowIdx++);
      r.values = [
        idx + 1,
        dp.paidAtWib,
        dp.jenis,
        sanitizeExcelText(dp.partyName),
        sanitizeExcelText(dp.walletName),
        dp.amount,
        sanitizeExcelText(dp.note ?? '-'),
      ];
      styleDataRow(r, 7, idx % 2 === 1);
      r.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(3).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(6).numFmt = NUM_FMT_IDR;
    });
  }

  autoFitColumns(wsDebts, [
    { min: 6, max: 7 },
    { min: 13, max: 22 },
    { min: 18, max: 26 },
    { min: 14, max: 18 },
    { min: 22, max: 26 },
    { min: 18, max: 22 },
    { min: 18, max: 24, wrap: true },
    { min: 18, max: 22 },
    { min: 13, max: 16 },
    { min: 20, max: 24 },
    { min: 22, max: 38, wrap: true },
  ]);
  configurePrintSetup(wsDebts);

  // =========================================================================
  // SHEET 5: 5. Anggaran
  // =========================================================================
  applyBanner(
    wsBudgets,
    'G',
    'ANGGARAN KATEGORI & REALISASI — MONETRA',
    `Periode Realisasi: ${metadata.periodLabel} (${metadata.periodStartWib} s.d. ${metadata.periodEndWib}) | Cashflow Purity: Hanya Expense`
  );

  const budgetHeaderRow = wsBudgets.getRow(4);
  budgetHeaderRow.values = [
    'No',
    'Kategori',
    'Batas Anggaran',
    'Realisasi Periode',
    'Sisa Anggaran',
    '% Terpakai',
    'Status',
  ];
  styleTableHeaderRow(budgetHeaderRow, 7);
  wsBudgets.autoFilter = 'A4:G4';

  const budgetStartRow = 5;
  let budgetRowIdx = budgetStartRow;

  if (snapshot.budgets.length === 0) {
    const emptyBudgetRow = wsBudgets.getRow(budgetRowIdx++);
    wsBudgets.mergeCells(`A${emptyBudgetRow.number}:G${emptyBudgetRow.number}`);
    emptyBudgetRow.getCell(1).value =
      'Belum ada batas anggaran kategori yang dikonfigurasi.';
    emptyBudgetRow.getCell(1).alignment = {
      vertical: 'middle',
      horizontal: 'center',
    };
    styleDataRow(emptyBudgetRow, 7, false, { italic: true, muted: true });
  } else {
    snapshot.budgets.forEach((b, idx) => {
      const r = wsBudgets.getRow(budgetRowIdx++);
      const pctRatio = b.limit > 0 ? b.spent / b.limit : 0;
      const statusDisplay =
        b.status === 'Melebihi' ? 'Melebihi Batas' : b.status;

      r.values = [
        idx + 1,
        sanitizeExcelText(b.category),
        b.limit,
        b.spent,
        {
          formula: `C${r.number}-D${r.number}`,
          result: b.remaining,
        },
        {
          formula: `IF(C${r.number}>0,D${r.number}/C${r.number},0)`,
          result: pctRatio,
        },
        statusDisplay,
      ];
      styleDataRow(r, 7, idx % 2 === 1);
      r.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(3).numFmt = NUM_FMT_IDR;
      r.getCell(4).numFmt = NUM_FMT_IDR;
      r.getCell(5).numFmt = NUM_FMT_IDR;
      r.getCell(6).numFmt = NUM_FMT_PERCENT;
      r.getCell(7).alignment = { vertical: 'middle', horizontal: 'center' };

      const statusPalette =
        b.status === 'Melebihi'
          ? { fill: COLORS.badgeDangerFill, text: COLORS.textNegative }
          : b.status === 'Waspada'
            ? { fill: COLORS.badgeWarningFill, text: COLORS.textWarning }
            : { fill: COLORS.badgeSuccessFill, text: COLORS.textPositive };

      r.getCell(7).fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: statusPalette.fill },
      };
      r.getCell(7).font = {
        ...r.getCell(7).font,
        bold: true,
        color: { argb: statusPalette.text },
      };
    });
  }

  const budgetEndRow = Math.max(budgetStartRow, budgetRowIdx - 1);
  const hasBudgets = snapshot.budgets.length > 0;
  const totalBudgetLimit = snapshot.budgets.reduce((s, b) => s + b.limit, 0);
  const totalBudgetSpent = snapshot.budgets.reduce((s, b) => s + b.spent, 0);
  const totalBudgetRemaining = totalBudgetLimit - totalBudgetSpent;
  const totalBudgetPct =
    totalBudgetLimit > 0 ? totalBudgetSpent / totalBudgetLimit : 0;

  const budgetTotalRow = wsBudgets.getRow(budgetRowIdx++);
  budgetTotalRow.values = [
    '',
    'TOTAL ANGGARAN VS REALISASI',
    hasBudgets
      ? {
          formula: `SUM(C${budgetStartRow}:C${budgetEndRow})`,
          result: totalBudgetLimit,
        }
      : 0,
    hasBudgets
      ? {
          formula: `SUM(D${budgetStartRow}:D${budgetEndRow})`,
          result: totalBudgetSpent,
        }
      : 0,
    hasBudgets
      ? {
          formula: `SUM(E${budgetStartRow}:E${budgetEndRow})`,
          result: totalBudgetRemaining,
        }
      : 0,
    hasBudgets
      ? {
          formula: `IF(C${budgetTotalRow.number}>0,D${budgetTotalRow.number}/C${budgetTotalRow.number},0)`,
          result: totalBudgetPct,
        }
      : 0,
    '',
  ];
  styleTotalRow(budgetTotalRow, 7);
  budgetTotalRow.getCell(3).numFmt = NUM_FMT_IDR;
  budgetTotalRow.getCell(4).numFmt = NUM_FMT_IDR;
  budgetTotalRow.getCell(5).numFmt = NUM_FMT_IDR;
  budgetTotalRow.getCell(6).numFmt = NUM_FMT_PERCENT;

  autoFitColumns(wsBudgets, [
    { min: 6, max: 8 },
    { min: 22, max: 30 },
    { min: 18, max: 22 },
    { min: 18, max: 22 },
    { min: 18, max: 22 },
    { min: 13, max: 16 },
    { min: 16, max: 20 },
  ]);
  configurePrintSetup(wsBudgets);

  // =========================================================================
  // SHEET 6: 6. Audit & Rekonsiliasi
  // =========================================================================
  applyBanner(
    wsAudit,
    'H',
    'RIWAYAT AUDIT & REKONSILIASI SALDO — MONETRA',
    `Periode: ${metadata.periodLabel} | Status Integritas Ledger: ${
      metadata.ledgerHealthy
        ? 'SEHAT (Drift Rp 0)'
        : `PERLU PERHATIAN (Drift Rp ${Math.round(metadata.totalDrift).toLocaleString('id-ID')})`
    }`
  );

  const auditHeaderRow = wsAudit.getRow(4);
  auditHeaderRow.values = [
    'No',
    'Tanggal (WIB)',
    'Dompet',
    'Saldo Sebelum',
    'Target Saldo',
    'Selisih (+/-)',
    'Metode',
    'Catatan / Alasan',
  ];
  styleTableHeaderRow(auditHeaderRow, 8);
  wsAudit.autoFilter = 'A4:H4';

  if (snapshot.reconciliations.length === 0) {
    const emptyAuditRow = wsAudit.getRow(5);
    wsAudit.mergeCells('A5:H5');
    emptyAuditRow.getCell(1).value =
      'Belum ada riwayat rekonsiliasi saldo pada periode ini.';
    emptyAuditRow.getCell(1).alignment = {
      vertical: 'middle',
      horizontal: 'center',
    };
    styleDataRow(emptyAuditRow, 8, false, { italic: true, muted: true });
  } else {
    snapshot.reconciliations.forEach((rec, idx) => {
      const r = wsAudit.getRow(5 + idx);
      r.values = [
        idx + 1,
        rec.reconciledAtWib,
        sanitizeExcelText(rec.walletName),
        rec.recordedBalance,
        rec.actualBalance,
        rec.delta,
        rec.resolutionLabel,
        sanitizeExcelText(rec.note ?? '-'),
      ];
      styleDataRow(r, 8, idx % 2 === 1);
      r.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(4).numFmt = NUM_FMT_IDR;
      r.getCell(5).numFmt = NUM_FMT_IDR;
      r.getCell(6).numFmt = NUM_FMT_IDR_SIGNED;
      r.getCell(6).font = {
        ...r.getCell(6).font,
        bold: true,
        color: {
          argb:
            rec.delta > 0
              ? COLORS.textPositive
              : rec.delta < 0
                ? COLORS.textNegative
                : COLORS.textSecondary,
        },
      };
    });
  }

  autoFitColumns(wsAudit, [
    { min: 6, max: 8 },
    { min: 20, max: 24 },
    { min: 20, max: 28 },
    { min: 18, max: 22 },
    { min: 18, max: 22 },
    { min: 18, max: 22 },
    { min: 20, max: 26 },
    { min: 24, max: 42, wrap: true },
  ]);
  configurePrintSetup(wsAudit);

  // =========================================================================
  // SHEET 1: 1. Ringkasan (Executive Dashboard referencing Sheet 2 & Sheet 4)
  // =========================================================================
  const ledgerBadge = metadata.ledgerHealthy
    ? 'SEHAT — Drift Rp 0'
    : `PERHATIAN — Total Drift Rp ${metadata.totalDrift.toLocaleString('id-ID')}`;

  applyBanner(
    wsSummary,
    'G',
    'LAPORAN KEUANGAN PRIBADI — MONETRA',
    `Periode: ${metadata.periodLabel} (${metadata.periodStartWib} s.d. ${metadata.periodEndWib})  |  Dicetak: ${metadata.generatedAtWib}  |  Ledger: ${ledgerBadge}`
  );
  wsSummary.getCell('A1').font = {
    name: FONT_NAME,
    size: 16,
    bold: true,
    color: { argb: COLORS.white },
  };
  wsSummary.getRow(1).height = 34;
  wsSummary.getRow(2).height = 24;
  wsSummary.getRow(3).height = 10;

  // 4 KPI Cards (Rows 4-5)
  wsSummary.getRow(4).height = 20;
  wsSummary.getRow(5).height = 30;

  // Card 1: Net Worth (A4:B5)
  writeKpiCard(
    wsSummary,
    'A',
    'B',
    'KEKAYAAN BERSIH (NET WORTH)',
    {
      formula: 'C5+E5-G5',
      result: summary.netWorth,
    },
    NUM_FMT_IDR,
    {
      fill: COLORS.kpiMintFill,
      border: COLORS.kpiMintBorder,
      valueColor:
        summary.netWorth >= 0 ? COLORS.textPositive : COLORS.textNegative,
    }
  );

  // Card 2: Total Saldo Likuid (C4:D5) -> refs Sheet 2 active total
  writeKpiCard(
    wsSummary,
    'C',
    'D',
    'TOTAL SALDO LIKUID',
    {
      formula: `'2. Dompet & Saldo'!F${walletActiveTotalRow}`,
      result: summary.totalLiquidBalance,
    },
    NUM_FMT_IDR,
    {
      fill: COLORS.kpiSlateFill,
      border: COLORS.kpiSlateBorder,
      valueColor: COLORS.textPrimary,
    }
  );

  // Card 3: Total Piutang Aktif (E4:F5) -> refs Sheet 4 receivable total
  writeKpiCard(
    wsSummary,
    'E',
    'F',
    'TOTAL PIUTANG AKTIF',
    {
      formula: `'4. Utang & Piutang'!H${receivableTotalRowNum}`,
      result: summary.totalReceivable,
    },
    NUM_FMT_IDR,
    {
      fill: COLORS.kpiAmberFill,
      border: COLORS.kpiAmberBorder,
      valueColor: COLORS.textWarning,
    }
  );

  // Card 4: Total Utang Aktif (G4:G5) -> refs Sheet 4 payable total
  writeKpiCard(
    wsSummary,
    'G',
    'G',
    'TOTAL UTANG AKTIF',
    {
      formula: `'4. Utang & Piutang'!H${payableTotalRowNum}`,
      result: summary.totalPayable,
    },
    NUM_FMT_IDR,
    {
      fill: COLORS.kpiRoseFill,
      border: COLORS.kpiRoseBorder,
      valueColor: COLORS.textNegative,
    }
  );

  wsSummary.getRow(6).height = 12;

  // Cashflow Summary Section (Rows 7-13)
  wsSummary.mergeCells('A7:G7');
  const cfBanner = wsSummary.getCell('A7');
  cfBanner.value = `RINGKASAN ARUS KAS PERIODE (${metadata.periodLabel.toUpperCase()})`;
  cfBanner.font = {
    name: FONT_NAME,
    size: 10,
    bold: true,
    color: { argb: COLORS.white },
  };
  cfBanner.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: COLORS.subHeaderFill },
  };
  cfBanner.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  wsSummary.getRow(7).height = 24;

  const cashflowItems: Array<{
    label: string;
    value: ExcelJS.CellValue;
    numFmt?: string;
    color: string;
    bold?: boolean;
  }> = [
    {
      label: 'Pemasukan Murni (Income)',
      value: summary.periodIncome,
      numFmt: NUM_FMT_IDR,
      color: COLORS.textPositive,
      bold: true,
    },
    {
      label: 'Pengeluaran Murni (Expense)',
      value: summary.periodExpense,
      numFmt: NUM_FMT_IDR,
      color: COLORS.textNegative,
      bold: true,
    },
    {
      label: 'Arus Kas Bersih (Net Cashflow)',
      value: { formula: 'C8-C9', result: summary.netCashflow },
      numFmt: NUM_FMT_IDR_SIGNED,
      color:
        summary.netCashflow >= 0 ? COLORS.textPositive : COLORS.textNegative,
      bold: true,
    },
    {
      label: 'Rasio Tabungan (Savings Rate)',
      value:
        summary.savingsRatePercent !== null
          ? {
              formula: 'IF(C8>0,(C8-C9)/C8,0)',
              result: summary.savingsRatePercent / 100,
            }
          : '-',
      numFmt: summary.savingsRatePercent !== null ? NUM_FMT_PERCENT : undefined,
      color: COLORS.textPrimary,
      bold: true,
    },
    {
      label: 'Jumlah Transaksi Aktif',
      value: summary.transactionCount,
      numFmt: '#,##0',
      color: COLORS.textPrimary,
    },
  ];

  cashflowItems.forEach((item, idx) => {
    const rNum = 8 + idx;
    const r = wsSummary.getRow(rNum);
    wsSummary.mergeCells(`A${rNum}:B${rNum}`);
    wsSummary.mergeCells(`C${rNum}:D${rNum}`);
    wsSummary.mergeCells(`E${rNum}:G${rNum}`);

    const labelCell = r.getCell(1);
    labelCell.value = item.label;
    labelCell.font = {
      name: FONT_NAME,
      size: 10,
      bold: item.bold ?? false,
      color: { argb: COLORS.textPrimary },
    };

    const valCell = r.getCell(3);
    valCell.value = item.value;
    if (item.numFmt) valCell.numFmt = item.numFmt;
    valCell.font = {
      name: FONT_NAME,
      size: 10,
      bold: item.bold ?? false,
      color: { argb: item.color },
    };
    valCell.alignment = { vertical: 'middle', horizontal: 'right' };

    const noteCell = r.getCell(5);
    noteCell.value =
      idx === 0
        ? 'Hanya transaksi bertipe Pemasukan'
        : idx === 1
          ? 'Hanya transaksi bertipe Pengeluaran'
          : idx === 2
            ? 'Pemasukan Murni dikurangi Pengeluaran Murni'
            : idx === 3
              ? 'Persentase dana tersimpan dari Pemasukan'
              : 'Total catatan non-deleted pada periode';
    noteCell.font = {
      name: FONT_NAME,
      size: 9,
      italic: true,
      color: { argb: COLORS.textSecondary },
    };

    const bg = idx % 2 === 1 ? COLORS.zebraEvenFill : COLORS.white;
    for (let c = 1; c <= 7; c++) {
      r.getCell(c).fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: bg },
      };
      r.getCell(c).border = thinBorder();
      r.getCell(c).alignment = {
        ...(r.getCell(c).alignment ?? {}),
        vertical: 'middle',
      };
    }
    r.height = 22;
  });

  wsSummary.mergeCells('A13:G13');
  const purityNote = wsSummary.getCell('A13');
  purityNote.value =
    'Catatan Akuntansi (Cashflow Purity): Transfer antar dompet, penyesuaian rekonsiliasi, talangan, pelunasan, dan cicilan utang/piutang TIDAK dihitung sebagai pemasukan atau pengeluaran agar arus kas tetap murni.';
  purityNote.font = {
    name: FONT_NAME,
    size: 9,
    italic: true,
    color: { argb: COLORS.textSecondary },
  };
  wsSummary.getRow(13).height = 20;
  wsSummary.getRow(14).height = 10;

  // Category Breakdown Table (Row 15+)
  wsSummary.mergeCells('A15:G15');
  const catBanner = wsSummary.getCell('A15');
  catBanner.value = 'PENGELUARAN PER KATEGORI (TERBESAR KE TERKECIL)';
  catBanner.font = {
    name: FONT_NAME,
    size: 10,
    bold: true,
    color: { argb: COLORS.white },
  };
  catBanner.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: COLORS.subHeaderFill },
  };
  catBanner.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  wsSummary.getRow(15).height = 24;

  const catHeaderRow = wsSummary.getRow(16);
  catHeaderRow.values = [
    'No',
    'Kategori',
    'Jumlah Transaksi',
    'Total Pengeluaran',
    'Porsi %',
    'Proporsi Visual',
    'Keterangan',
  ];
  styleTableHeaderRow(catHeaderRow, 7);

  let sumRowIdx = 17;
  const catStartRow = sumRowIdx;

  if (summary.expenseByCategory.length === 0) {
    const emptyCat = wsSummary.getRow(sumRowIdx++);
    wsSummary.mergeCells(`A${emptyCat.number}:G${emptyCat.number}`);
    emptyCat.getCell(1).value = 'Belum ada pengeluaran pada periode ini.';
    emptyCat.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
    styleDataRow(emptyCat, 7, false, { italic: true, muted: true });
  } else {
    summary.expenseByCategory.forEach((cat, idx) => {
      const r = wsSummary.getRow(sumRowIdx++);
      r.values = [
        idx + 1,
        sanitizeExcelText(cat.categoryName),
        cat.transactionCount,
        cat.amount,
        cat.percent / 100,
        buildProportionalBar(cat.percent),
        idx === 0 ? 'Kategori pengeluaran terbesar' : '',
      ];
      styleDataRow(r, 7, idx % 2 === 1);
      r.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(3).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(3).numFmt = '#,##0';
      r.getCell(4).numFmt = NUM_FMT_IDR;
      r.getCell(5).numFmt = NUM_FMT_PERCENT;
      r.getCell(6).font = {
        ...r.getCell(6).font,
        color: { argb: COLORS.primaryHeaderFill },
      };
    });
  }

  const catEndRow = Math.max(catStartRow, sumRowIdx - 1);
  const hasCats = summary.expenseByCategory.length > 0;
  const catTotalRow = wsSummary.getRow(sumRowIdx++);
  catTotalRow.values = [
    '',
    'TOTAL PENGELUARAN',
    hasCats
      ? {
          formula: `SUM(C${catStartRow}:C${catEndRow})`,
          result: summary.expenseByCategory.reduce(
            (s, c) => s + c.transactionCount,
            0
          ),
        }
      : 0,
    hasCats
      ? {
          formula: `SUM(D${catStartRow}:D${catEndRow})`,
          result: summary.periodExpense,
        }
      : 0,
    hasCats ? 1 : 0,
    '',
    '',
  ];
  styleTotalRow(catTotalRow, 7);
  catTotalRow.getCell(3).alignment = { vertical: 'middle', horizontal: 'center' };
  catTotalRow.getCell(3).numFmt = '#,##0';
  catTotalRow.getCell(4).numFmt = NUM_FMT_IDR;
  catTotalRow.getCell(5).numFmt = NUM_FMT_PERCENT;

  // Brief Active Wallets Summary Table on Sheet 1
  sumRowIdx += 1;
  const walletMiniBannerRow = sumRowIdx++;
  wsSummary.mergeCells(`A${walletMiniBannerRow}:G${walletMiniBannerRow}`);
  const wMiniBanner = wsSummary.getCell(`A${walletMiniBannerRow}`);
  wMiniBanner.value = 'POSISI RINGKAS DOMPET AKTIF';
  wMiniBanner.font = {
    name: FONT_NAME,
    size: 10,
    bold: true,
    color: { argb: COLORS.white },
  };
  wMiniBanner.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: COLORS.subHeaderFill },
  };
  wMiniBanner.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  wsSummary.getRow(walletMiniBannerRow).height = 24;

  const wMiniHeader = wsSummary.getRow(sumRowIdx++);
  wMiniHeader.values = [
    'No',
    'Nama Dompet',
    'Tipe',
    'Saldo Saat Ini',
    'Porsi Likuid %',
    'Mutasi Periode',
    'Status Ledger',
  ];
  styleTableHeaderRow(wMiniHeader, 7);

  const activeWallets = snapshot.wallets.filter((w) => !w.isArchived);
  if (activeWallets.length === 0) {
    const emptyW = wsSummary.getRow(sumRowIdx++);
    wsSummary.mergeCells(`A${emptyW.number}:G${emptyW.number}`);
    emptyW.getCell(1).value = 'Belum ada dompet aktif.';
    emptyW.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
    styleDataRow(emptyW, 7, false, { italic: true, muted: true });
  } else {
    activeWallets.forEach((w, idx) => {
      const r = wsSummary.getRow(sumRowIdx++);
      const share =
        summary.totalLiquidBalance > 0
          ? w.currentBalance / summary.totalLiquidBalance
          : 0;
      r.values = [
        idx + 1,
        sanitizeExcelText(w.isDefault ? `${w.name} (Utama)` : w.name),
        w.type.toUpperCase(),
        w.currentBalance,
        share,
        w.periodNetMutation,
        w.ledgerDrift === 0
          ? 'Sehat'
          : `Drift ${w.ledgerDrift < 0 ? '-' : ''}Rp ${Math.abs(Math.round(w.ledgerDrift)).toLocaleString('id-ID')}`,
      ];
      styleDataRow(r, 7, idx % 2 === 1);
      r.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(3).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(4).numFmt = NUM_FMT_IDR;
      r.getCell(5).numFmt = NUM_FMT_PERCENT;
      r.getCell(6).numFmt = NUM_FMT_IDR_SIGNED;
      r.getCell(7).alignment = { vertical: 'middle', horizontal: 'center' };
      r.getCell(7).font = {
        ...r.getCell(7).font,
        bold: true,
        color: {
          argb: w.ledgerDrift === 0 ? COLORS.textPositive : COLORS.textNegative,
        },
      };
    });
  }

  autoFitColumns(wsSummary, [
    { min: 8, max: 10 },
    { min: 24, max: 30 },
    { min: 18, max: 20 },
    { min: 20, max: 24 },
    { min: 16, max: 20 },
    { min: 16, max: 20 },
    { min: 24, max: 30 },
  ]);
  configurePrintSetup(wsSummary);

  return wb;
}

export async function buildFinancialReportXlsxBuffer(
  snapshot: FinancialReportSnapshot
): Promise<ArrayBuffer> {
  const wb = await buildFinancialReportWorkbook(snapshot);
  const raw = await wb.xlsx.writeBuffer();
  if (raw instanceof ArrayBuffer) {
    return raw;
  }
  const uint8 = new Uint8Array(raw as Uint8Array);
  return uint8.buffer.slice(uint8.byteOffset, uint8.byteOffset + uint8.byteLength);
}
