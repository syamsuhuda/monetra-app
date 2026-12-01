const DEFAULT_TZ = 'Asia/Jakarta';

/**
 * Formats an integer IDR amount as Indonesian Rupiah without decimals, e.g. `Rp25.000` or `-Rp25.000`.
 */
export function formatRupiah(amount: number): string {
  const isNegative = amount < 0;
  const abs = Math.abs(Math.round(amount));
  const formatted = abs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${isNegative ? '-' : ''}Rp${formatted}`;
}

/**
 * Formats an ISO timestamp into WIB (Asia/Jakarta), e.g. `19 Nov 2026, 23:45 WIB`.
 */
export function formatDateTimeWIB(
  isoDate: string | Date,
  timeZone: string = DEFAULT_TZ
): string {
  const date = typeof isoDate === 'string' ? new Date(isoDate) : isoDate;
  const formatted = new Intl.DateTimeFormat('id-ID', {
    timeZone,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);

  return `${formatted.replace('.', ':')} WIB`;
}

/**
 * Formats a date-only label in WIB, e.g. `19 Nov 2026`.
 */
export function formatDateWIB(
  isoDate: string | Date,
  timeZone: string = DEFAULT_TZ
): string {
  const date = typeof isoDate === 'string' ? new Date(isoDate) : isoDate;
  return new Intl.DateTimeFormat('id-ID', {
    timeZone,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date);
}

/**
 * Computes half-open UTC ISO boundaries [startIso, endIso) for 'today' or 'month'
 * in Asia/Jakarta (UTC+7), matching getWibDayRange/getWibMonthRange & get_period_summary (< p_end_ts).
 */
export function getWibPeriodRange(
  period: 'today' | 'month',
  now: Date = new Date()
): { startIso: string; endIso: string } {
  const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
  const wibNow = new Date(now.getTime() + WIB_OFFSET_MS);

  const year = wibNow.getUTCFullYear();
  const month = wibNow.getUTCMonth();
  const day = period === 'month' ? 1 : wibNow.getUTCDate();

  const startUtcMs = Date.UTC(year, month, day, 0, 0, 0, 0) - WIB_OFFSET_MS;
  const endExclusiveUtcMs =
    period === 'month'
      ? Date.UTC(year, month + 1, 1, 0, 0, 0, 0) - WIB_OFFSET_MS
      : Date.UTC(year, month, day + 1, 0, 0, 0, 0) - WIB_OFFSET_MS;

  return {
    startIso: new Date(startUtcMs).toISOString(),
    endIso: new Date(endExclusiveUtcMs).toISOString(),
  };
}
