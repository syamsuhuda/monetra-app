import { Hono } from 'hono';
import {
  buildFinancialReportSnapshot,
  type ExportReportPeriodInput,
} from '../../services/exportReportService';
import {
  type CsvDelimiter,
  generateTransactionsCsv,
} from '../../utils/csvExport';
import {
  formatWibDateAndTime,
  getWibDayRange,
  getWibMonthRange,
  getWibYearRange,
} from '../../utils/wibDate';
import type { Env } from '../../types/env';
import { resolveWebContext } from './helpers';

export const webExportRoutes = new Hono<{ Bindings: Env }>();

const EXPORT_MONTH_NAMES_ID = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
];

/**
 * GET /api/v1/web/export/csv?scope=monthly|yearly|custom|all&period=YYYY-MM|YYYY&from=YYYY-MM-DD&to=YYYY-MM-DD&delimiter=comma|semicolon
 */
webExportRoutes.get('/export/csv', async (c) => {
  const scope = c.req.query('scope')?.trim();
  const period = c.req.query('period')?.trim() || '';
  const fromParam = c.req.query('from')?.trim() || '';
  const toParam = c.req.query('to')?.trim() || '';
  const delimiterParam = c.req.query('delimiter')?.trim() || 'comma';

  if (scope !== 'monthly' && scope !== 'yearly' && scope !== 'custom' && scope !== 'all') {
    return c.json(
      { error: 'Parameter scope harus bernilai "monthly", "yearly", "custom", atau "all".' },
      400
    );
  }

  if (delimiterParam !== 'comma' && delimiterParam !== 'semicolon') {
    return c.json(
      { error: 'Parameter delimiter harus bernilai "comma" atau "semicolon".' },
      400
    );
  }

  let range: { startIso: string; endExclusiveIso: string };
  let normalizedPeriod: string;
  let periodLabel: string;

  if (scope === 'monthly') {
    try {
      const m = getWibMonthRange(period);
      range = { startIso: m.startIso, endExclusiveIso: m.endExclusiveIso };
      normalizedPeriod = m.month;
      const [yStr, mStr] = m.month.split('-');
      const mIdx = Number.parseInt(mStr, 10) - 1;
      periodLabel = `${EXPORT_MONTH_NAMES_ID[mIdx] ?? mStr} ${yStr}`;
    } catch {
      return c.json(
        { error: 'Format period bulanan tidak valid. Gunakan YYYY-MM.' },
        400
      );
    }
  } else if (scope === 'yearly') {
    try {
      const y = getWibYearRange(period);
      range = { startIso: y.startIso, endExclusiveIso: y.endExclusiveIso };
      normalizedPeriod = y.year;
      periodLabel = `Tahun ${y.year}`;
    } catch {
      return c.json(
        { error: 'Format period tahunan tidak valid. Gunakan YYYY (2000-2100).' },
        400
      );
    }
  } else if (scope === 'custom') {
    if (!fromParam || !toParam) {
      return c.json(
        { error: 'Parameter from dan to (YYYY-MM-DD) wajib diisi untuk rentang kustom.' },
        400
      );
    }
    try {
      const fromRange = getWibDayRange(fromParam);
      const toRange = getWibDayRange(toParam);
      if (fromRange.date > toRange.date) {
        return c.json(
          { error: 'Tanggal "from" tidak boleh lebih besar dari tanggal "to".' },
          400
        );
      }
      range = { startIso: fromRange.startIso, endExclusiveIso: toRange.endExclusiveIso };
      normalizedPeriod = `${fromRange.date}_sd_${toRange.date}`;
      periodLabel = `${fromRange.date} s.d. ${toRange.date}`;
    } catch {
      return c.json(
        { error: 'Format tanggal from/to tidak valid. Gunakan YYYY-MM-DD.' },
        400
      );
    }
  } else {
    range = {
      startIso: '2000-01-01T00:00:00+07:00',
      endExclusiveIso: '2101-01-01T00:00:00+07:00',
    };
    normalizedPeriod = 'Semua_Riwayat';
    periodLabel = 'Semua Riwayat';
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { txService, user } = resolvedCtx.ctx;

  const { rows } = await txService.exportTransactionsForCsv(user.id, range);
  const delimiter: CsvDelimiter = delimiterParam === 'semicolon' ? ';' : ',';

  const csvRows = rows.map((r) => {
    const { date, time } = formatWibDateAndTime(r.transactionDate);
    return {
      date,
      timeWib: time,
      type: r.type,
      description: r.description,
      categoryName: r.categoryName,
      walletName: r.walletName,
      amount: r.amount,
      signedDelta: r.signedDelta ?? null,
    };
  });

  const csvContent = generateTransactionsCsv({
    rows: csvRows,
    periodLabel,
    delimiter,
  });

  return new Response(csvContent, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="Monetra_Laporan_${normalizedPeriod}.csv"`,
      'Cache-Control': 'no-store',
      'X-Export-Count': String(rows.length),
    },
  });
});

/**
 * GET /api/v1/web/export/report
 * Supports:
 * 1) ?month=YYYY-MM
 * 2) ?from=YYYY-MM-DD&to=YYYY-MM-DD
 * 3) ?scope=all
 */
webExportRoutes.get('/export/report', async (c) => {
  const monthParam = c.req.query('month')?.trim();
  const fromParam = c.req.query('from')?.trim();
  const toParam = c.req.query('to')?.trim();
  const scopeParam = c.req.query('scope')?.trim();

  let period: ExportReportPeriodInput;

  if (scopeParam === 'all') {
    if (monthParam || fromParam || toParam) {
      return c.json(
        {
          error:
            'Parameter scope=all tidak boleh digabungkan dengan month, from, atau to.',
        },
        400
      );
    }
    period = { scope: 'all' };
  } else if (scopeParam !== undefined && scopeParam !== '') {
    return c.json(
      { error: 'Parameter scope tidak valid. Gunakan scope=all atau month/from-to.' },
      400
    );
  } else if (monthParam) {
    if (fromParam || toParam) {
      return c.json(
        { error: 'Pilih salah satu: month=YYYY-MM atau from=YYYY-MM-DD&to=YYYY-MM-DD.' },
        400
      );
    }
    try {
      const m = getWibMonthRange(monthParam);
      period = { scope: 'month', month: m.month };
    } catch {
      return c.json(
        { error: 'Format month tidak valid. Gunakan YYYY-MM (contoh: 2026-10).' },
        400
      );
    }
  } else if (fromParam || toParam) {
    if (!fromParam || !toParam) {
      return c.json(
        { error: 'Rentang tanggal kustom wajib menyertakan parameter from dan to (YYYY-MM-DD).' },
        400
      );
    }
    try {
      const fromRange = getWibDayRange(fromParam);
      const toRange = getWibDayRange(toParam);
      if (fromRange.date > toRange.date) {
        return c.json(
          { error: 'Tanggal "from" tidak boleh lebih besar dari tanggal "to".' },
          400
        );
      }
      period = { scope: 'custom', from: fromRange.date, to: toRange.date };
    } catch {
      return c.json(
        { error: 'Format tanggal from/to tidak valid. Gunakan YYYY-MM-DD.' },
        400
      );
    }
  } else {
    return c.json(
      {
        error:
          'Wajib menyertakan salah satu parameter periode: month=YYYY-MM, from=YYYY-MM-DD&to=YYYY-MM-DD, atau scope=all.',
      },
      400
    );
  }

  const resolvedCtx = await resolveWebContext(c);
  if (!resolvedCtx.ok) return resolvedCtx.response;
  const { supabase, user } = resolvedCtx.ctx;

  const snapshot = await buildFinancialReportSnapshot(supabase, {
    userId: user.id,
    defaultWalletId: user.default_wallet_id ?? null,
    period,
  });

  c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
  c.header('Pragma', 'no-cache');

  return c.json(snapshot, 200);
});
