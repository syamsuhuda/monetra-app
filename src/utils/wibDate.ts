const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const MONTH_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/;

export interface WibMonthRange {
  month: string;
  startIso: string;
  endExclusiveIso: string;
}

export interface WibDayRange {
  date: string;
  startIso: string;
  endExclusiveIso: string;
}

export interface WibYearRange {
  year: string;
  startIso: string;
  endExclusiveIso: string;
}

const DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const YEAR_REGEX = /^(\d{4})$/;

/**
 * Validates `YYYY-MM` (01..12) and returns exact WIB (+07:00) half-open bounds:
 * `[startIso, endExclusiveIso)`, handling year rollover (e.g. 2026-12 -> 2027-01).
 */
export function getWibMonthRange(month: string): WibMonthRange {
  const trimmed = month.trim();
  const match = trimmed.match(MONTH_REGEX);
  if (!match) {
    throw new Error(`Invalid WIB month format: "${month}". Expected YYYY-MM.`);
  }

  const year = Number.parseInt(match[1], 10);
  if (year < 2000 || year > 2100) {
    throw new Error(`Year out of supported range (2000-2100): "${month}".`);
  }
  const monthNum = Number.parseInt(match[2], 10);

  const nextYear = monthNum === 12 ? year + 1 : year;
  const nextMonthNum = monthNum === 12 ? 1 : monthNum + 1;
  const nextMonthStr = String(nextMonthNum).padStart(2, '0');
  const monthStr = String(monthNum).padStart(2, '0');

  return {
    month: `${year}-${monthStr}`,
    startIso: `${year}-${monthStr}-01T00:00:00+07:00`,
    endExclusiveIso: `${nextYear}-${nextMonthStr}-01T00:00:00+07:00`,
  };
}

/**
 * Returns the current WIB (UTC+7) month string as `YYYY-MM`.
 */
export function getCurrentWibMonth(now: Date = new Date()): string {
  const wib = new Date(now.getTime() + WIB_OFFSET_MS);
  const year = wib.getUTCFullYear();
  const month = String(wib.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

/**
 * Returns the current WIB (UTC+7) calendar date as `YYYY-MM-DD`.
 */
export function getCurrentWibDate(now: Date = new Date()): string {
  const wib = new Date(now.getTime() + WIB_OFFSET_MS);
  const year = wib.getUTCFullYear();
  const month = String(wib.getUTCMonth() + 1).padStart(2, '0');
  const day = String(wib.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Validates `YYYY-MM-DD` (including real calendar dates like rejecting `2026-02-30`)
 * and returns exact WIB (+07:00) half-open bounds in UTC ISO:
 * `[00:00:00+07:00, nextDay 00:00:00+07:00)`.
 */
export function getWibDayRange(dateStr: string): WibDayRange {
  const trimmed = dateStr.trim();
  const match = trimmed.match(DATE_REGEX);
  if (!match) {
    throw new Error(`Invalid WIB date format: "${dateStr}". Expected YYYY-MM-DD.`);
  }

  const year = Number.parseInt(match[1], 10);
  const monthNum = Number.parseInt(match[2], 10);
  const dayNum = Number.parseInt(match[3], 10);

  const checkUtc = new Date(Date.UTC(year, monthNum - 1, dayNum));
  if (
    checkUtc.getUTCFullYear() !== year ||
    checkUtc.getUTCMonth() !== monthNum - 1 ||
    checkUtc.getUTCDate() !== dayNum
  ) {
    throw new Error(`Invalid calendar date: "${dateStr}".`);
  }

  const startMs = Date.UTC(year, monthNum - 1, dayNum) - WIB_OFFSET_MS;
  const endMs = Date.UTC(year, monthNum - 1, dayNum + 1) - WIB_OFFSET_MS;

  return {
    date: `${match[1]}-${match[2]}-${match[3]}`,
    startIso: new Date(startMs).toISOString(),
    endExclusiveIso: new Date(endMs).toISOString(),
  };
}

/**
 * Returns the WIB calendar day of month (`1..31`) for an ISO timestamp.
 */
export function getWibDayOfMonth(isoTimestamp: string): number | null {
  const ms = Date.parse(isoTimestamp);
  if (Number.isNaN(ms)) return null;
  return new Date(ms + WIB_OFFSET_MS).getUTCDate();
}

/**
 * Validates `YYYY` (2000..2100) and returns exact WIB (+07:00) half-open bounds in UTC ISO:
 * `[YYYY-01-01T00:00:00+07:00, (YYYY+1)-01-01T00:00:00+07:00)`.
 */
export function getWibYearRange(year: string): WibYearRange {
  const trimmed = year.trim();
  const match = trimmed.match(YEAR_REGEX);
  if (!match) {
    throw new Error(`Invalid WIB year format: "${year}". Expected YYYY.`);
  }

  const yearNum = Number.parseInt(match[1], 10);
  if (yearNum < 2000 || yearNum > 2100) {
    throw new Error(`Year out of supported range (2000-2100): "${year}".`);
  }

  const startMs = Date.UTC(yearNum, 0, 1) - WIB_OFFSET_MS;
  const endMs = Date.UTC(yearNum + 1, 0, 1) - WIB_OFFSET_MS;

  return {
    year: trimmed,
    startIso: new Date(startMs).toISOString(),
    endExclusiveIso: new Date(endMs).toISOString(),
  };
}

/**
 * Formats an ISO timestamp into WIB `YYYY-MM-DD` and `HH:mm`.
 */
export function formatWibDateAndTime(isoTimestamp: string): {
  date: string;
  time: string;
} {
  const ms = Date.parse(isoTimestamp);
  if (Number.isNaN(ms)) {
    return { date: '', time: '' };
  }
  const wib = new Date(ms + WIB_OFFSET_MS);
  const y = wib.getUTCFullYear();
  const m = String(wib.getUTCMonth() + 1).padStart(2, '0');
  const d = String(wib.getUTCDate()).padStart(2, '0');
  const hh = String(wib.getUTCHours()).padStart(2, '0');
  const mm = String(wib.getUTCMinutes()).padStart(2, '0');
  return {
    date: `${y}-${m}-${d}`,
    time: `${hh}:${mm}`,
  };
}
