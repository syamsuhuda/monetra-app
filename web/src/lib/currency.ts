/**
 * Formats an integer IDR amount as Indonesian Rupiah without decimals.
 * Negative values always format as `-Rp3.000.000` (never `Rp3.000.000` or `Rp-3.000.000`).
 */
export function formatRupiah(amount: number): string {
  const rounded = Math.round(Number.isFinite(amount) ? amount : 0);
  const sign = rounded < 0 ? "-" : "";
  return `${sign}Rp${Math.abs(rounded).toLocaleString("id-ID")}`;
}

/**
 * Compact Indonesian currency tick label for chart Y-axes (e.g. "0", "500rb", "2jt", "10jt").
 */
export function formatCompactIdrAxis(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "0";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);

  const fmtUnit = (num: number, unit: string) => {
    const fixed = num >= 10 ? Math.round(num).toString() : num.toFixed(1).replace(/\.0$/, "");
    return `${sign}${fixed.replace(".", ",")}${unit}`;
  };

  if (abs >= 1_000_000_000) return fmtUnit(abs / 1_000_000_000, "M");
  if (abs >= 1_000_000) return fmtUnit(abs / 1_000_000, "jt");
  if (abs >= 1_000) return fmtUnit(abs / 1_000, "rb");
  return `${sign}${Math.round(abs)}`;
}

/**
 * Formats a percentage using Indonesian decimal comma (e.g. 38.5 -> "38,5%").
 */
export function formatPercentId(value: number): string {
  if (!Number.isFinite(value)) return "0%";
  const rounded = Math.round(value * 10) / 10;
  const str = Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toFixed(1).replace(".", ",");
  return `${str}%`;
}
