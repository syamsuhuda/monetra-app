export type CsvDelimiter = ',' | ';';

export interface CsvExportRow {
  date: string;
  timeWib: string;
  type: 'income' | 'expense' | 'transfer' | 'adjustment' | 'talangan' | 'pelunasan';
  description: string;
  categoryName: string;
  walletName: string;
  toWalletName?: string | null;
  amount: number;
  signedDelta?: number | null;
}

const CSV_HEADERS = [
  'Tanggal',
  'Jam (WIB)',
  'Jenis',
  'Deskripsi',
  'Kategori',
  'Dompet',
  'Uang Masuk (Rp)',
  'Uang Keluar (Rp)',
  'Nominal Lainnya (Rp)',
] as const;

const FORMULA_PREFIX_REGEX = /^[\t\r\n]|^\s*[=+\-@]/;

/**
 * Escapes a single CSV cell according to RFC 4180 + CSV Formula Injection protection.
 * - Replaces internal CR/LF with single space so rows never break.
 * - Prefixes dangerous leading characters (`=`, `+`, `-`, `@`, tab) with `'` for text cells.
 * - Pure numeric cells are never formula-prefixed.
 */
export function escapeCsvCell(
  value: string | number | null | undefined,
  delimiter: CsvDelimiter,
  isNumeric: boolean = false
): string {
  if (value === null || value === undefined || value === '') {
    return '';
  }

  if (isNumeric) {
    const num = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(num) ? String(Math.round(num)) : '';
  }

  let text = String(value).replace(/\r\n|\r|\n/g, ' ');
  if (FORMULA_PREFIX_REGEX.test(text)) {
    text = `'${text}`;
  }

  const needsQuotes =
    text.includes(delimiter) ||
    text.includes('"') ||
    /^\s|\s$/.test(text);

  if (!needsQuotes) {
    return text;
  }

  return `"${text.replace(/"/g, '""')}"`;
}

function mapTypeLabel(type: CsvExportRow['type']): string {
  switch (type) {
    case 'income':
      return 'Uang Masuk';
    case 'expense':
      return 'Uang Keluar';
    case 'transfer':
      return 'Pindah Saldo';
    case 'adjustment':
      return 'Penyesuaian Saldo';
    case 'talangan':
      return 'Talangan';
    case 'pelunasan':
      return 'Pelunasan';
  }
}

export function generateTransactionsCsv(params: {
  rows: CsvExportRow[];
  periodLabel: string;
  delimiter?: CsvDelimiter;
}): string {
  const delimiter: CsvDelimiter = params.delimiter ?? ',';
  const lines: string[] = [];

  const pushRow = (cells: Array<{ v: string | number; num?: boolean }>) => {
    lines.push(
      cells.map((c) => escapeCsvCell(c.v, delimiter, Boolean(c.num))).join(delimiter)
    );
  };

  pushRow(CSV_HEADERS.map((h) => ({ v: h })));

  let totalIncome = 0;
  let totalExpense = 0;

  for (const row of params.rows) {
    const absAmount = Math.round(Math.abs(Number(row.amount || 0)));
    const rawAmount = Math.round(Number(row.amount || 0));

    let incomeVal: string | number = '';
    let expenseVal: string | number = '';
    let otherVal: string | number = '';

    if (row.type === 'income') {
      incomeVal = absAmount;
      totalIncome += absAmount;
    } else if (row.type === 'expense') {
      expenseVal = absAmount;
      totalExpense += absAmount;
    } else if (row.type === 'adjustment') {
      if (row.signedDelta !== null && row.signedDelta !== undefined && Number.isFinite(Number(row.signedDelta))) {
        otherVal = Math.round(Number(row.signedDelta));
      } else if (rawAmount < 0) {
        otherVal = rawAmount;
      } else if (row.description.includes('(+')) {
        otherVal = absAmount;
      } else if (row.description.includes('(-')) {
        otherVal = -absAmount;
      } else {
        otherVal = rawAmount;
      }
    } else {
      otherVal = absAmount;
    }

    const walletDisplay =
      row.type === 'transfer' && row.toWalletName
        ? `${row.walletName} -> ${row.toWalletName}`
        : row.walletName;

    pushRow([
      { v: row.date },
      { v: row.timeWib },
      { v: mapTypeLabel(row.type) },
      { v: row.description },
      { v: row.categoryName },
      { v: walletDisplay },
      { v: incomeVal, num: incomeVal !== '' },
      { v: expenseVal, num: expenseVal !== '' },
      { v: otherVal, num: otherVal !== '' },
    ]);
  }

  // Blank separator line before summary block
  lines.push('');

  pushRow([{ v: 'RINGKASAN PERIODE' }, { v: params.periodLabel }]);
  pushRow([{ v: 'Total Uang Masuk (Rp)' }, { v: totalIncome, num: true }]);
  pushRow([{ v: 'Total Uang Keluar (Rp)' }, { v: totalExpense, num: true }]);
  pushRow([{ v: 'Selisih (Rp)' }, { v: totalIncome - totalExpense, num: true }]);
  pushRow([{ v: 'Jumlah Catatan' }, { v: params.rows.length, num: true }]);

  // UTF-8 BOM at the very first character for Windows Excel compatibility
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
